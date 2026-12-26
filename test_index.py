"""Offline smoke and rollback tests for FTS5. All data is synthetic."""
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import memory_index as idx
import quick_memory as quick


class IndexTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "test.db"
        self.backup = self.db.with_suffix(".sqlite")
        with closing(sqlite3.connect(self.db)) as c:
            c.execute("""CREATE TABLE memories(id INTEGER PRIMARY KEY, content_hash, content,
                      tags, memory_type, metadata, created_at, deleted_at, superseded_by, store)""")
            c.execute(idx.TABLE)
            for sql in idx.triggers(False).values():
                c.execute(sql)
            c.execute("""INSERT INTO memories VALUES
                      (1,'hash',?, '', 'decision','{}',1,NULL,NULL,'default')""",
                      ('Hello 中文测试 a"b a%b a_b c\\d OR* 😀🌏📝',))
            c.execute("INSERT INTO memories(id,content) VALUES (2,'obsolete')")
            c.execute("DELETE FROM memories WHERE id=2")
            c.commit()

    def test_rebuild_and_mutation(self):
        self.assertEqual(idx.repair(self.db, self.backup)["rows"], 1)
        with closing(idx.read_db(self.backup)) as old, closing(sqlite3.connect(self.db)) as c:
            self.assertEqual(idx.schema(old), "legacy")
            self.assertEqual(idx.fingerprint(old), idx.fingerprint(c))
            for query in ['中文', '中文测', 'HelLo', 'a"b', 'a%b', 'a_b', 'c\\d', 'OR*', '😀🌏📝', 'absent']:
                with patch.object(quick, "INDEXED", False):
                    expected = quick._fetch(self.db, query)
                statements = []
                c.set_trace_callback(statements.append)
                with patch.object(quick, "INDEXED", True):
                    self.assertEqual(quick._fetch(self.db, query, c), expected)
                self.assertEqual(any(" MATCH " in s for s in statements), len(query) >= 3)
            c.execute("UPDATE memories SET tags='new'")
            c.execute("UPDATE memories SET id=3, content='fresh'")
            c.commit()
            self.assertTrue(idx.check(self.db)["consistent"])
            c.execute("DELETE FROM memories")
            c.commit()
            self.assertTrue(idx.check(self.db)["consistent"])

    def test_unknown_schema(self):
        with closing(sqlite3.connect(self.db)) as c:
            c.execute("DROP TRIGGER memories_fts_ad")
        with self.assertRaises(RuntimeError):
            idx.repair(self.db, self.backup)
        self.assertFalse(self.backup.exists())
        self.assertTrue(quick._fetch(self.db, "hello"))

    def test_rollback_and_backup_collision(self):
        with patch.object(idx, "verify", side_effect=RuntimeError("injected")):
            with self.assertRaises(RuntimeError):
                idx.repair(self.db, self.backup)
        with closing(idx.read_db(self.db)) as c:
            self.assertEqual(idx.schema(c), "legacy")
        with self.assertRaises(FileExistsError):
            idx.repair(self.db, self.backup)
        with self.assertRaises(RuntimeError):
            idx.repair(self.db, fresh=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
