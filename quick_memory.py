#!/usr/bin/env python3
"""Fast read-only substring pre-check for memory_search (no mode argument).

Protocol: `python -I quick_memory.py`; stdin is one JSON line with the tool
arguments, stdout is one JSON line: an MCP result or `null` (fall back to the
full backend). The database is opened with mode=ro and query_only; no writes.

The answer is a compact exact-mode candidate summary, not full memory text.
Every hit keeps its hash, type, date and a keyword-adjacent short snippet.
Up to five hits are rendered into min(max_response_chars, 1200) characters;
hits are kept first and snippets shrink before any hit is dropped. One
global hint points to mode="hybrid", and "Found N memories" reports the
number actually shown. Explicit mode, extra filters, no result, overly broad
matches, >8000 caps and other pre-existing fallbacks are unchanged.
"""

import json
import os
from collections import OrderedDict
import re
import sqlite3
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import memory_index
sys.path.pop(0)

INDEXED = os.environ.get("MEMORY_INDEXED_SEARCH", "1") == "1"

DB_PATH = Path(os.environ.get("MCP_MEMORY_SQLITE_PATH") or Path(__file__).resolve().parent / "data" / "sqlite_vec.db")
DEFAULT_LIMIT = 5
DEFAULT_MAX_CHARS = 3000  # agent/proxy default for the quick path
MAX_MAX_CHARS = 8000      # larger explicit caps keep the old fallback
MAX_MATCHES = 300         # broader than this is not a concrete project keyword
CANDIDATES = 40
BUSY_MS = 800
SNIPPET_CHARS = 80        # keyword-adjacent short summary
RENDER_BUDGET = 1200      # default summary ceiling, even if cap is larger
# (snippet width, legacy detail flag); width 0 keeps hash/type/date only.
SNIPPET_STEPS = ((240, False), (80, False), (56, False), (36, True), (0, True))

ALLOWED = {"query", "limit", "max_response_chars"}
GENERIC = {
    "memory", "memories", "remember", "recall", "search", "find", "lookup",
    "what", "about", "recent", "latest", "status", "update", "project",
    "task", "note", "notes", "info", "information", "context", "summary",
    "handoff", "decision", "decisions", "session", "sessions", "prompt",
    "log", "logs", "content", "detail", "details", "all", "any",
}
CJK_GENERIC = (
    "记忆", "回忆", "搜索", "查找", "检索", "项目", "任务", "状态", "进展",
    "更新", "最近", "内容", "信息", "记录", "摘要", "交接", "决定", "决策",
    "总结", "情况", "问题", "日志", "会话", "提示", "详情", "全部",
)

_LOG = (
    "(lower(coalesce(tags,'')) LIKE '%zcode-session%'"
    " OR lower(coalesce(tags,'')) LIKE '%prompt%'"
    " OR (lower(coalesce(metadata,'')) LIKE '%deltas%'"
    " AND (lower(coalesce(metadata,'')) LIKE '%session%'"
    " OR lower(coalesce(metadata,'')) LIKE '%sess_%')))"
)
_SCORE = f"""(
 CASE memory_type
  WHEN 'decision' THEN 60 WHEN 'milestone' THEN 50 WHEN 'note' THEN 15
  WHEN 'learning' THEN 15 WHEN 'gotcha' THEN 12 WHEN 'finding' THEN 12
  WHEN 'bug' THEN 10 WHEN 'reference' THEN 5 ELSE 0 END
 + CASE WHEN created_at >= ? THEN 12 WHEN created_at >= ? THEN 7
        WHEN created_at >= ? THEN 3 ELSE 0 END
 + CASE WHEN NOT {_LOG} AND (
      lower(coalesce(tags,'')) LIKE '%handoff%'
      OR lower(coalesce(tags,'')) LIKE '%交接%'
      OR lower(coalesce(content,'')) LIKE '%handoff%'
      OR lower(coalesce(content,'')) LIKE '%交接%'
   ) THEN 25 ELSE 0 END
 - CASE WHEN {_LOG} THEN 80 ELSE 0 END
)"""
_SQL = f"""SELECT content_hash, content, tags, memory_type, created_at,
 {_SCORE} AS score, metadata, COUNT(*) OVER () AS total,
 SUM(CASE WHEN NOT {_LOG} THEN 1 ELSE 0 END) OVER () AS real_total
 FROM memories
 WHERE deleted_at IS NULL AND superseded_by IS NULL
   AND coalesce(store, 'default') = 'default'
   AND content LIKE ? ESCAPE '\\'
 ORDER BY score DESC, created_at DESC
 LIMIT {CANDIDATES}"""


def _specific(query):
    """Reject short or generic queries; keep concrete project keywords."""
    low = query.casefold()
    if len(re.sub(r"\s+", "", low)) < 2:
        return False
    ascii_tokens = re.findall(r"[a-z0-9][a-z0-9_.:/+-]*", low)
    cjk = re.sub(r"[^㐀-鿿]", "", low)
    for word in CJK_GENERIC:
        cjk = cjk.replace(word, "")
    return len(cjk) >= 2 or any(
        len(token) >= 3 and token not in GENERIC for token in ascii_tokens
    )


def _parse(raw):
    if not isinstance(raw, dict) or "mode" in raw:
        return None
    if set(raw) - ALLOWED:
        return None
    query = raw.get("query")
    if not isinstance(query, str):
        return None
    query = " ".join(query.split())
    if not 2 <= len(query) <= 200 or not _specific(query):
        return None
    limit = raw.get("limit", DEFAULT_LIMIT)
    cap = raw.get("max_response_chars", DEFAULT_MAX_CHARS)
    limit = DEFAULT_LIMIT if limit is None else limit
    cap = DEFAULT_MAX_CHARS if cap is None else cap
    if type(limit) is not int or not 1 <= limit <= DEFAULT_LIMIT:
        return None
    if type(cap) is not int or not 1 <= cap <= MAX_MAX_CHARS:
        return None
    return query, limit, cap


def _escape_like(query):
    return "%" + query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def _is_log(tags, metadata):
    tags = (tags or "").casefold()
    metadata = (metadata or "").casefold()
    return (
        "zcode-session" in tags
        or "prompt" in tags
        or ("deltas" in metadata and ("session" in metadata or "sess_" in metadata))
    )


def _connect(db):
    uri = db.resolve().as_uri() + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=BUSY_MS / 1000)
    con.execute("PRAGMA query_only = ON")
    con.execute(f"PRAGMA busy_timeout = {BUSY_MS}")
    return con


# FTS selects candidates only. Preserve literal LIKE filtering and all score rules.
_INDEX_SQL = _SQL.replace("AND content LIKE", """AND id IN
   (SELECT rowid FROM memory_content_fts WHERE memory_content_fts MATCH ?)
   AND content LIKE""")


def _fetch(db, query, conn=None):
    con = conn if conn is not None else _connect(db)
    try:
        now = time.time()
        params = (now - 7 * 86400, now - 30 * 86400, now - 180 * 86400,
                  _escape_like(query))
        if INDEXED and len(query) >= 3 and "\0" not in query:
            try:
                if memory_index.schema(con) == "ready":
                    phrase = '"' + query.replace('"', '""') + '"'
                    return con.execute(_INDEX_SQL, (*params[:3], phrase, params[3])).fetchall()
            except sqlite3.Error:
                pass
        return con.execute(_SQL, params).fetchall()
    finally:
        if conn is None:
            con.close()


# Treat a backtick-quoted path with spaces as a single token.
_PATH_TOKEN = re.compile(r'`[^`\n]{1,236}`|[^\s`,;，。；、<>"]+')


def _snippet(content, query, width=SNIPPET_CHARS):
    """Keep a short window around the matched keyword."""
    flat = re.sub(r"\s+", " ", content or "").strip()
    index = flat.casefold().find(query.casefold())
    if index < 0:
        return flat[:width] + ("…" if len(flat) > width else "")
    span = min(width, SNIPPET_CHARS)
    start = max(0, index - span // 3)
    end = min(len(flat), start + span)
    if width > span:
        # Expand only cut paths. Never open a path from a memory.
        left, right = max(0, start - width), min(len(flat), end + width)
        for token in _PATH_TOKEN.finditer(flat, left, right):
            a, b = token.span()
            if (a == left and left) or (b == right and right < len(flat)):
                continue
            if not (a < start < b or a < end < b):
                continue
            value = token.group()
            if ('/' not in value and '\\' not in value) or any(c in value for c in ('?', '://', '=')):
                continue
            if max(end, b) - min(start, a) <= width:
                start, end = min(start, a), max(end, b)
    return ("…" if start else "") + flat[start:end] + ("…" if end < len(flat) else "")


def _entry(number, row, query, width):
    content_hash, content, _tags, memory_type, created_at = row[:5]
    stamp = time.strftime("%Y-%m-%d", time.localtime(created_at or 0))
    line = f"{number}. hash={content_hash} type={memory_type or '-'} date={stamp}"
    if width > 0:
        line += f' | "{_snippet(content, query, width)}"'
    return line


def _header(shown, real_total, budget, compact, budget_limited):
    """State the shown count; the hybrid hint appears once, here only."""
    note = ""
    if real_total > shown:
        note = f" of {real_total} matched"
        if budget_limited:
            note += f", budget {budget}"
    if compact:
        return f'mode=exact; Found {shown} memories{note}. full: mode="hybrid"'
    return (
        f"mode=exact (local read-only substring); Found {shown} memories{note}."
        f' Full results: mode="hybrid".'
    )


def _dedupe(rows):
    """Drop repeated content so logs/duplicates do not crowd the summary."""
    seen = set()
    unique = []
    for row in rows:
        key = re.sub(r"\s+", " ", row[1] or "").strip().casefold()
        if key in seen:
            continue
        seen.add(key)
        unique.append(row)
    return unique


def _render(query, rows, real_total, cap):
    """Keep five hits first, then shrink snippets; drop hits last."""
    budget = min(cap, RENDER_BUDGET)
    candidates = rows[:DEFAULT_LIMIT]
    compact = budget < 320
    for count in range(len(candidates), 0, -1):
        for width, _legacy in SNIPPET_STEPS:
            lines = [
                _header(count, real_total, budget, compact,
                        budget_limited=count < len(candidates))
            ]
            for number, row in enumerate(candidates[:count], 1):
                lines.append(_entry(number, row, query, width))
            text = "\n".join(lines)
            if len(text) <= budget:
                return text
    return None


def answer(raw, db_path=DB_PATH, conn=None):
    """Return an MCP result dict, or None to fall back to the full backend."""
    try:
        parsed = _parse(raw)
        if not parsed:
            return None
        query, limit, cap = parsed
        db = Path(db_path)
        if not db.is_file():
            return None
        rows = _fetch(db, query, conn)
        if not rows:
            return None
        real_total = rows[0][8] or 0
        if real_total > MAX_MATCHES:
            return None
        picks = _dedupe(
            [row for row in rows if not _is_log(row[2], row[6])]
        )[:limit]
        if not picks:
            if real_total:
                return None  # The top rows missed a non-log record.
            msg = 'No curated exact hit. Only session logs matched. For raw history use mode="hybrid".'
            return {"content": [{"type": "text", "text": msg[:cap]}], "isError": False}
        text = _render(query, picks, real_total, cap)
        if text is None:
            return None                       # not even one compact hit fits
        return {"content": [{"type": "text", "text": text}], "isError": False}
    except Exception:
        return None


class Reader:
    """Short-lived read-only connection. Never reuse results across commits or file replacement."""
    def __init__(self, db):
        self.db = Path(db)
        self.conn = self.identity = self.version = None
        self.cache = OrderedDict()

    def close(self):
        if self.conn is not None:
            self.conn.close()
        self.conn = None
        self.cache.clear()

    def query(self, args):
        key = _parse(args)
        if not key:
            return None
        stat = self.db.stat()
        identity = (stat.st_dev, stat.st_ino)
        if self.conn is None or identity != self.identity:
            self.close()
            self.conn = _connect(self.db)
            self.identity = identity
        version = self.conn.execute("PRAGMA data_version").fetchone()[0]
        if version != self.version:
            self.cache.clear()
            self.version = version
        now = time.monotonic()
        row = self.cache.get(key)
        if row and now - row[0] < 5:
            self.cache.move_to_end(key)
            return row[1]
        result = answer(args, self.db, self.conn)
        if result is not None:
            self.cache[key] = (now, result)
            if len(self.cache) > 32:
                self.cache.popitem(last=False)
        return result


def pipe():
    reader = Reader(DB_PATH)
    try:
        for line in sys.stdin:
            request = {}
            try:
                request = json.loads(line)
                result = reader.query(request["params"]["arguments"])
            except (OSError, sqlite3.Error, KeyError, ValueError, TypeError):
                reader.close()
                result = None
            print(json.dumps({"id": request.get("id"), "result": result},
                             ensure_ascii=False, separators=(",", ":")), flush=True)
    finally:
        reader.close()


def main():
    # Windows + `python -I`: stdin/stdout fall back to the locale codec (cp936),
    # which corrupts CJK JSON in both directions. The protocol is UTF-8.
    for stream in (sys.stdin, sys.stdout):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8", errors="strict")
            except Exception:
                pass
    if "--pipe" in sys.argv:
        return pipe()
    try:
        raw = json.loads(sys.stdin.readline() or "null")
        result = answer(raw)
    except Exception:
        result = None
    payload = "null" if result is None else json.dumps(
        result, ensure_ascii=False, separators=(",", ":")
    )
    sys.stdout.write(payload + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
