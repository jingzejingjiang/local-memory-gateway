#!/usr/bin/env python3
"""Unit tests for quick_memory.py using synthetic data only."""

import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import quick_memory as qm
from memory_worker import select_graph
from unittest.mock import patch


def _cluster():
    now = time.time()
    rows = [
        # hash, content, tags, type, metadata, created_at, deleted_at, superseded_by, store
        ("h-decision", "Alpha Project handoff: choose local sqlite read-only fast path.",
         "project:alpha,handoff", "decision", "{}", now - 3600, None, None, "default"),
        ("h-milestone", "Alpha Project milestone: first slice shipped.",
         "project:alpha", "milestone", "{}", now - 7200, None, None, "default"),
        ("h-doc", "Alpha Project documentation overview of the module.",
         "project:alpha", "document", "{}", now - 400 * 86400, None, None, "default"),
        ("h-log", "Alpha Project session transcript prompt dump.",
         "zcode-session,project:demo", "note", "{}", now - 60, None, None, "default"),
        ("h-deleted", "Alpha Project deleted copy.", "project:alpha", "decision",
         "{}", now - 30, now - 10, None, "default"),
        ("h-superseded", "Alpha Project superseded copy.", "project:alpha", "decision",
         "{}", now - 30, None, "h-decision", "default"),
        ("h-other-store", "Alpha Project other store copy.", "project:alpha", "decision",
         "{}", now - 30, None, None, "work"),
        ("h-wild", "abcXcd marker for escaping.", "misc", "document",
         "{}", now - 60, None, None, "default"),
        ("h-onlylog", "onlylog session transcript prompt dump.",
         "zcode-session", "note", "{}", now - 60, None, None, "default"),
        ("h-long", "longcap marker " + "x" * 5000, "misc", "document",
         "{}", now - 60, None, None, "default"),
        ("h-cjk", "星河项目 交接：采取本地只读检索方案。",
         "project:xinghe", "decision", "{}", now - 1800, None, None, "default"),
        ("h-dupe-1", "dupeprobe repeated content line.", "misc", "note",
         "{}", now - 120, None, None, "default"),
        ("h-dupe-2", "dupeprobe repeated content line.", "misc", "note",
         "{}", now - 60, None, None, "default"),
    ]
    rows.append(("h-budget-1",
                 "budgetprobe decision: keep the summary compact and ordered.",
                 "project:budget", "decision", "{}", now - 20, None, None, "default"))
    for index in range(2, 9):
        rows.append((f"h-budget-{index}",
                     f"budgetprobe note {index}: compact summary candidate for budget checks.",
                     "project:budget", "note", "{}", now - index * 60,
                     None, None, "default"))
    for index in range(2, 7):
        rows.append((f"h-cjk-{index}",
                     f"星河项目 交接：第{index}条中文摘要，关键词附近内容。",
                     "project:xinghe", "note", "{}", now - index * 120,
                     None, None, "default"))
    return rows


class QuickMemoryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.db = Path(cls.tmp.name) / "synthetic.db"
        con = sqlite3.connect(cls.db)
        con.execute(
            """CREATE TABLE memories (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 content_hash TEXT UNIQUE NOT NULL, content TEXT NOT NULL,
                 tags TEXT, memory_type TEXT, metadata TEXT,
                 created_at REAL, deleted_at REAL DEFAULT NULL,
                 superseded_by TEXT, store TEXT DEFAULT 'default')"""
        )
        con.executemany(
            "INSERT INTO memories (content_hash, content, tags, memory_type, metadata,"
            " created_at, deleted_at, superseded_by, store) VALUES (?,?,?,?,?,?,?,?,?)",
            _cluster(),
        )
        con.commit()
        con.close()
        cls.before = hashlib.sha256(cls.db.read_bytes()).hexdigest()

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def call(self, args):
        return qm.answer(args, self.db)

    def test_ranked_hit_and_exclusions(self):
        result = self.call({"query": "Alpha Project"})
        self.assertIsNotNone(result)
        self.assertFalse(result["isError"])
        text = result["content"][0]["text"]
        self.assertIn("Found 3 memories", text)
        self.assertIn('mode="hybrid"', text)
        self.assertLess(text.index("hash=h-decision"), text.index("hash=h-milestone"))
        self.assertIn("hash=h-decision", text)
        for bad in ("h-log", "h-deleted", "h-superseded", "h-other-store"):
            self.assertNotIn(bad, text)

    def test_cjk_substring(self):
        result = self.call({"query": "星河项目"})
        self.assertIsNotNone(result)
        self.assertIn("h-cjk", result["content"][0]["text"])

    def test_protocol_shape(self):
        result = self.call({"query": "Alpha Project", "limit": 1})
        self.assertEqual(result["content"][0]["type"], "text")
        self.assertEqual(len(result["content"]), 1)
        self.assertIs(result["isError"], False)

    def test_mode_or_extra_keys_fall_back(self):
        self.assertIsNone(self.call({"query": "Alpha Project", "mode": "semantic"}))
        self.assertIsNone(self.call({"query": "Alpha Project", "tags": ["x"]}))
        self.assertIsNone(self.call({"query": "Alpha Project", "after": "2024-01-01"}))

    def test_short_generic_and_no_result_fall_back(self):
        for query in ("a", "记忆", "memory search", "handoff", "zzzz absent"):
            self.assertIsNone(self.call({"query": query}), query)
        self.assertIsNone(self.call({}))
        self.assertIsNone(self.call({"query": 3}))

    def test_preserve_paths_within_preview_budget(self):
        path = "artifacts/releases/" + "sample-folder/" * 5 + "demo-app.exe"
        body = "Stable build " + path + "，verified."
        for term in ("demo-app.exe", "Stable build"):
            self.assertIn(path, qm._snippet(body, term, 240))
        win = r"`C:\Sample Files\long path with spaces\output\new-build.exe`"
        self.assertIn(win, qm._snippet("release " + win, "new-build.exe", 240))
        self.assertNotIn("hidden", qm._snippet("sample https://invalid.example/" + "x"*80 + "?secret=hidden", "sample", 240))
        rows = [(str(i), body, "", "note", 1) for i in range(5)]
        for cap in (800, 1200):
            preview = qm._render("demo-app.exe", rows, 5, cap)
            self.assertLessEqual(len(preview), cap)
            self.assertEqual(preview.count("hash="), 5)

    def test_budget_caps_fall_back(self):
        self.assertIsNone(self.call({"query": "Alpha Project", "limit": 6}))
        self.assertIsNone(self.call({"query": "Alpha Project", "limit": 0}))
        self.assertIsNone(self.call({"query": "Alpha Project", "limit": True}))
        self.assertIsNone(self.call({"query": "Alpha Project", "max_response_chars": 8001}))
        self.assertIsNotNone(
            self.call({"query": "Alpha Project", "max_response_chars": 8000}))

    def test_default_summary_is_compact_english(self):
        self.assertEqual(qm.DEFAULT_LIMIT, 5)
        self.assertEqual(qm.DEFAULT_MAX_CHARS, 3000)
        self.assertEqual(qm.MAX_MAX_CHARS, 8000)
        result = self.call({"query": "budgetprobe"})
        self.assertIsNotNone(result)
        text = result["content"][0]["text"]
        self.assertTrue(text.startswith("mode=exact"))
        self.assertIn('mode="hybrid"', text)
        self.assertLessEqual(len(text), 1200)
        self.assertIn("Found 5 memories", text)
        self.assertEqual(text.count("hash="), 5)
        self.assertLess(text.index("hash=h-budget-1"), text.index("hash=h-budget-2"))
        self.assertIn('"budgetprobe', text)
        self.assertEqual(text.count('mode="hybrid"'), 1)
        for token in ("type=", "date="):
            self.assertIn(token, text)

    def test_default_summary_is_compact_cjk(self):
        result = self.call({"query": "星河项目"})
        self.assertIsNotNone(result)
        text = result["content"][0]["text"]
        self.assertIn("h-cjk", text)
        self.assertIn("星河项目", text)
        self.assertIn("交接", text)
        self.assertLessEqual(len(text), 1200)
        self.assertIn("Found 5 memories", text)
        self.assertEqual(text.count("hash="), 5)
        self.assertEqual(text.count('mode="hybrid"'), 1)
        for token in ("type=", "date="):
            self.assertIn(token, text)

    def test_small_budget_reduces_hits_not_backend(self):
        for cap in (240, 200):
            result = self.call(
                {"query": "budgetprobe", "max_response_chars": cap})
            self.assertIsNotNone(result, cap)
            text = result["content"][0]["text"]
            self.assertLessEqual(len(text), cap)
            self.assertIn("mode=exact", text)
            self.assertLess(text.count("hash="), 5)
            self.assertGreaterEqual(text.count("hash="), 1)

    def test_duplicate_content_is_collapsed(self):
        result = self.call({"query": "dupeprobe"})
        self.assertIsNotNone(result)
        text = result["content"][0]["text"]
        self.assertEqual(text.count("hash="), 1)
        self.assertIn("dupeprobe", text)

    def test_log_only_needs_explicit_history_search(self):
        text = self.call({"query": "onlylog"})["content"][0]["text"]
        self.assertIn("Only session logs", text)
        self.assertNotIn("transcript", text)
        self.assertIsNone(self.call({"query": "onlylog", "mode": "hybrid"}))
        self.assertLessEqual(len(self.call({"query": "onlylog", "max_response_chars": 12})["content"][0]["text"]), 12)

    def test_like_binding_escapes_wildcards(self):
        self.assertIsNone(self.call({"query": "abc_cd"}))
        self.assertIsNone(self.call({"query": "abc%cd"}))

    def test_single_line_cli_protocol(self):
        code = (
            "import sys,json;sys.path.insert(0,%r);import quick_memory as q;"
            "print(json.dumps(q.answer(json.loads(sys.stdin.readline()),sys.argv[1]),"
            "ensure_ascii=False))" % str(HERE)
        )
        proc = subprocess.run(
            [sys.executable, "-I", "-c", code, str(self.db)],
            input='{"query": "Alpha Project"}\n',
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.count("\n"), 1)
        parsed = json.loads(proc.stdout)
        self.assertIn("Found 3 memories", parsed["content"][0]["text"])
        self.assertIs(parsed["isError"], False)

    def test_database_untouched(self):
        self.call({"query": "Alpha Project"})
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), self.before)
        self.assertEqual(sorted(p.name for p in Path(self.tmp.name).iterdir()),
                         ["synthetic.db"])


class MappedGraphTest(unittest.TestCase):
    def test_graph_changes_only_with_matching_files(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"MEMORY_MAPPED_DIR": folder}):
            root = Path(folder)
            src, graph, weights = [root / n for n in ("model.onnx", "side.onnx", "side.weights")]
            for f in (src, graph, weights):
                f.write_bytes(b"fixture")
            self.assertEqual(select_graph(str(src)), str(src))
            stamp = {f.name: [f.stat().st_size, f.stat().st_mtime_ns] for f in (src, graph, weights)}
            (root / "verified.json").write_text(json.dumps(stamp), "utf8")
            self.assertEqual(select_graph(str(src)), str(graph))
            weights.write_bytes(b"changed weights")
            self.assertEqual(select_graph(str(src)), str(src))
            (root / "verified.json").write_text("{", "utf8")
            self.assertEqual(select_graph(str(src)), str(src))


if __name__ == "__main__":
    unittest.main(verbosity=2)
