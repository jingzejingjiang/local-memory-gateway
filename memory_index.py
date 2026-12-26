"""Verify or transactionally repair the 12.3.1 external-content FTS5 index."""
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
from contextlib import closing

FTS = "memory_content_fts"
TABLE = """CREATE VIRTUAL TABLE memory_content_fts USING fts5(
    content, content='memories', content_rowid='id', tokenize='trigram')"""
ADD = "INSERT INTO memory_content_fts(rowid, content) VALUES (new.id, new.content);"
OLD = "DELETE FROM memory_content_fts WHERE rowid = old.id;"
REMOVE = """INSERT INTO memory_content_fts(memory_content_fts, rowid, content)
            VALUES ('delete', old.id, old.content);"""


def triggers(fixed):
    remove = REMOVE if fixed else OLD
    update = ("UPDATE OF id, content ON memories "
              "WHEN old.id IS NOT new.id OR old.content IS NOT new.content"
              if fixed else "UPDATE ON memories")
    return {
        "memories_fts_ai": f"CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN {ADD} END",
        "memories_fts_ad": f"CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN {remove} END",
        "memories_fts_au": f"CREATE TRIGGER memories_fts_au AFTER {update} BEGIN {remove} {ADD} END",
    }


def normalized(sql):
    # Preserve literals and punctuation. Only insignificant whitespace varies.
    return re.findall(r"'(?:[^']|'')*'|\w+|[^\s]", sql.strip().rstrip(";"))


def schema(c):
    table = c.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (FTS,)).fetchone()
    if not table or normalized(table[0]) != normalized(TABLE):
        return "unsupported"
    actual = {k: normalized(s) for k, s in c.execute(
        "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='memories' "
        "AND instr(lower(sql), 'memory_content_fts') > 0")}
    for fixed, state in ((True, "ready"), (False, "legacy")):
        if actual == {k: normalized(s) for k, s in triggers(fixed).items()}:
            return state
    return "unsupported"


def verify(c):
    if c.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise RuntimeError("database integrity check failed")
    c.execute("INSERT INTO memory_content_fts(memory_content_fts,rank) VALUES('integrity-check',1)")


def read_db(db):
    return sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)


def fingerprint(c):
    """Cover all records including soft-deleted versions and all vector shadow tables."""
    digest = hashlib.sha256()
    tables = ["memories"] + sorted(row[0] for row in c.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'memory_embeddings_*'"))
    for name in tables:
        if not re.fullmatch(r"[A-Za-z0-9_]+", name):
            raise RuntimeError("unexpected table name")
        digest.update(name.encode())
        for row in c.execute(f'SELECT * FROM "{name}" ORDER BY 1'):
            for value in row:
                data = value if isinstance(value, bytes) else repr(value).encode()
                digest.update(b"B" if isinstance(value, bytes) else b"V")
                digest.update(len(data).to_bytes(8, "little"))
                digest.update(data)
    return digest.hexdigest()


def check(db):
    # FTS integrity-check is an INSERT command. Only issue it on an in-memory snapshot.
    with closing(read_db(db)) as src, closing(sqlite3.connect(":memory:")) as clone:
        src.backup(clone)
        mode = schema(clone)
        if mode == "unsupported":
            raise RuntimeError("unsupported index schema")
        clone.execute("PRAGMA temp_store=MEMORY")
        verify(clone)
        return {"schema": mode, "consistent": True}


def repair(db, backup=None, fresh=False):
    db = Path(db).resolve()
    with closing(sqlite3.connect(db.as_uri() + "?mode=rw", uri=True, timeout=5)) as c:
        c.execute("PRAGMA temp_store=MEMORY")
        c.execute("BEGIN IMMEDIATE")
        try:
            state = schema(c)
            if state == "unsupported":
                raise RuntimeError("unrecognized FTS table or triggers, refusing to replace")
            count = c.execute("SELECT count(*) FROM memories").fetchone()[0]
            if fresh and count:
                raise RuntimeError("new database has records, use index-repair")
            if c.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise RuntimeError("database integrity check failed")
            before = fingerprint(c)
            if not fresh:
                if backup is None:
                    backup = db.parent / "backups" / f"before-fts-{time.time_ns()}.sqlite"
                backup = Path(backup)
                backup.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                os.close(os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
                # A second read connection sees the same snapshot under our writer reservation.
                with closing(read_db(db)) as src, closing(sqlite3.connect(backup)) as dst:
                    src.backup(dst)
                with closing(read_db(backup)) as saved:
                    if saved.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or fingerprint(saved) != before:
                        raise RuntimeError("backup verification failed")
            if state == "legacy":
                for name, sql in triggers(True).items():
                    if name != "memories_fts_ai":
                        c.execute(f"DROP TRIGGER {name}")
                        c.execute(sql)
            c.execute("INSERT INTO memory_content_fts(memory_content_fts) VALUES('rebuild')")
            verify(c)
            if schema(c) != "ready" or before != fingerprint(c):
                raise RuntimeError("verification failed")
            c.commit()
        except BaseException:
            c.rollback()
            raise
    return {"schema": "ready", "consistent": True, "rows": count,
            "backup": None if fresh else backup.name, "recordsAndVectorsUnchanged": True}


if __name__ == "__main__":
    db = Path(os.environ["MCP_MEMORY_SQLITE_PATH"])
    command = sys.argv[1] if len(sys.argv) == 2 else ""
    try:
        if command == "index-check":
            result = check(db)
        elif command in ("index-repair", "new-empty"):
            result = repair(db, fresh=command == "new-empty")
        else:
            raise SystemExit("Expected index-check or index-repair")
        print(json.dumps(result))
    except (sqlite3.Error, OSError, RuntimeError) as exc:
        print(json.dumps({"ok": False, "reason": str(exc) if isinstance(exc, RuntimeError)
                          else getattr(exc, "sqlite_errorname", type(exc).__name__)}))
        sys.exit(1)
