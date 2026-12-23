"""No production database access. Simulate log rotation and installation."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1]/"deploy"/"mysql_guard.py"
spec = importlib.util.spec_from_file_location("guard", path)
g = importlib.util.module_from_spec(spec)
spec.loader.exec_module(g)


class TestGuard(unittest.TestCase):
    def test_limits(self):
        logs = [(f'binlog.{n:06d}', g.GIB) for n in range(1, 6)]
        self.assertIsNone(g.boundary(logs[:4], 84))
        self.assertEqual(g.boundary(logs, 42), "binlog.000004")
        self.assertEqual(g.boundary(logs[:3], 85), "binlog.000003")
        self.assertIsNone(g.boundary([("binlog.000005", 8*g.GIB)], 98))
        self.assertIsNone(g.boundary(logs[:1], 90))

    def test_invalid_index(self):
        for rows in [[["another.000100","42"]], [["binlog.000002","42"],["binlog.000001","42"]],
                     [["binlog.000001'","42"]], []]:
            with patch.object(g,"sql",return_value=rows), self.assertRaises(RuntimeError):
                g.logs("socket","/test/binlog")

    def test_refuse_replication_or_instance_change(self):
        with patch.object(g,"sql",return_value=[["1","0","0"]]), self.assertRaises(RuntimeError):
            g.standalone("socket")
        with self.assertRaises(RuntimeError):
            g.same_instance({"uuid":"other"},{"uuid":"test"})

    def test_warn_then_purge(self):
        entries = [(f'binlog.{n:06d}', g.GIB) for n in range(1, 7)]
        with tempfile.TemporaryDirectory() as tmp, patch.object(g, "FLAG", Path(tmp)/"flag"), \
            patch.object(g, "usage_of",return_value=92), patch.object(g,"standalone"), \
            patch.object(g,"logs",side_effect=[entries, entries, entries[-1:]]), patch.object(g,"sql") as sql:
            db = {"socket":"local","base":"/test/binlog"}
            g.check(db)
            sql.assert_not_called()
            g.check(db, True)
            sql.assert_called_once_with("local","PURGE BINARY LOGS TO 'binlog.000006'",timeout=45)
            self.assertTrue(g.FLAG.exists())

    def test_restore_persisted_and_global_separately(self):
        old = dict(socket="local", values={**g.POLICY, "binlog_row_image":"FULL"},
                   persisted={"binlog_expire_logs_seconds":"259200"})
        with patch.object(g,"sql") as sql, patch.object(g,"info",return_value=old):
            g.restore(old)
            sql.assert_any_call("local","RESET PERSIST IF EXISTS binlog_row_image")
            sql.assert_any_call("local","SET GLOBAL binlog_row_image = 'FULL'")
            sql.assert_any_call("local","SET PERSIST_ONLY binlog_expire_logs_seconds = 259200")
            sql.assert_any_call("local","SET GLOBAL binlog_expire_logs_seconds = 43200")


if __name__ == "__main__":
    unittest.main()
