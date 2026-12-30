import json
import os
from datetime import datetime, timezone
from pathlib import Path
import unittest
from unittest.mock import patch

from powgate import agent

ROOT = Path(__file__).resolve().parents[1]


class ReportTest(unittest.TestCase):
    def test_real_proposal_in_shadow_only(self):
        self.assertTrue((ROOT / "api/powgate_report.py").is_file(), "missing Vercel adapter")
        from api import powgate_report as api
        events = [
            {"kind": "challenge", "status": 200},
            {"kind": "verify", "status": 200, "solveMs": 210},
            {"kind": "verify", "status": 400},
            {"kind": "verify", "status": 429},
            {"kind": "list", "status": 200, "count": 13, "bytes": 1234},
            {"kind": "detail", "status": 200, "count": 1, "bytes": 5432},
            {"kind": "detail", "status": 404, "count": 1},
        ]
        shadow = [json.dumps({"v": 1, "rec": 5 if i < 3 else 4,
                              "reason": "violations" if i < 3 else "baseline"}) for i in range(10)]
        rows = [json.dumps(dict(e, source="test-address", cookie="private-token")) for e in events]
        with patch.object(agent, "propose", wraps=agent.propose) as actual:
            report = api.make_report("2026-12-01", shadow, rows)
            actual.assert_called_once()
        self.assertEqual(report["mode"], "shadow")
        self.assertEqual(report["stats"]["shadow"]["higher"], 3)
        for key in ("challenged", "passed", "failed", "verifyLimited"):
            self.assertEqual(report["stats"][key], 1)
        self.assertEqual(report["stats"]["solveMsSum"], 210)
        self.assertEqual(report["stats"]["listItems"], 13)
        self.assertEqual(report["stats"]["detailItems"], 1)
        self.assertEqual(report["stats"]["listBytes"], 1234)
        self.assertEqual(report["stats"]["detailBytes"], 5432)
        self.assertIn("adaptive.enabled", [c["path"] for c in report["proposal"]["changes"]])
        self.assertNotIn("newPolicy", report["proposal"])
        self.assertNotRegex(json.dumps(report), "test-address|private-token")
        self.assertEqual(api.make_report("2026-12-01", [], ["bad"])["proposal"]["changes"], [])
    def test_cron_auth_off_retention_and_outage(self):
        from api import powgate_report as api
        from unittest.mock import Mock
        now = datetime(2026, 12, 2, 1, tzinfo=timezone.utc)
        token = os.urandom(16).hex()
        auth = "Bearer " + token
        store = Mock(side_effect=[[], [json.dumps({"kind": "verify", "status": 200})], "OK"])
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(api.run(auth, now, store), 401)
            os.environ["CRON_SECRET"] = token
            self.assertEqual(api.run("", now, store), 401)
            os.environ["GATE_POLICY_MODE"] = " OFF "
            self.assertEqual(api.run(auth, now, store), 204)
            store.assert_not_called()
            os.environ["GATE_POLICY_MODE"] = "shadow"
            self.assertEqual(api.run(auth, now, store), 200)
            read, events, write = [c.args for c in store.call_args_list]
            self.assertEqual(read, ("HVALS", "dr:gatepolicy:shadow:2026-12-01"))
            self.assertEqual(events, ("LRANGE", "dr:powgate:events:2026-12-01", 0, 1999))
            self.assertEqual(write[:2], ("SET", "dr:powgate:report:2026-12-01"))
            self.assertEqual(write[3:], ("EX", 14*86400))
            self.assertEqual(json.loads(write[2])["stats"]["passed"], 1)
            broken = Mock(side_effect=TimeoutError())
            self.assertEqual(api.run(auth, now, broken), 503)
            self.assertEqual(broken.call_count, 1)
        config = json.loads((ROOT / "vercel.json").read_text())
        self.assertEqual(sum(job["path"] == "/api/powgate_report" for job in config["crons"]), 1)
    def test_function_entrypoint_and_request_boundary(self):
        from api import powgate_report as api
        from http.server import HTTPServer
        from threading import Thread
        from http.client import HTTPConnection
        token = os.urandom(16).hex()
        with HTTPServer(("127.0.0.1", 0), api.handler) as server, \
                patch.dict(os.environ, {"CRON_SECRET": token, "GATE_POLICY_MODE": "shadow"}), \
                patch.object(api, "command", side_effect=[[], [], "OK"]) as store:
            worker = Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                for auth, expected in [("", 401), ("Bearer " + token, 200)]:
                    conn = HTTPConnection(*server.server_address, timeout=4)
                    conn.request("GET", "/api/powgate_report", headers={"Authorization": auth})
                    response = conn.getresponse()
                    self.assertEqual(response.status, expected)
                    self.assertIn("no-store", response.getheader("Cache-Control"))
                    self.assertEqual(response.read(), b"")
                    conn.close()
                self.assertEqual(store.call_count, 3)
            finally:
                server.shutdown()
                worker.join(2)
