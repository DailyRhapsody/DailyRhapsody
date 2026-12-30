"""Daily shadow analysis. Deliberately no policy apply, solver or user-facing route."""

import hmac
import json
import os
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler

from powgate import agent


POLICY = {"difficulty": 4, "adaptive": {"enabled": False, "shadow": True},
          # Verification throttling is not a site-wide request limit.
          "rateLimit": False}
EVENT_CAP = 2000


def records(rows):
    for raw in rows:
        try:
            row = json.loads(raw) if isinstance(raw, str) else raw
        except ValueError:
            continue
        if isinstance(row, dict):
            yield row


def make_report(day, shadow_rows, events):
    shadow = {"buckets": 0, "higher": 0, "reasons": {}}
    for row in records(shadow_rows):
        reason = row.get("reason")
        if row.get("v") != 1 or row.get("rec") not in (4, 5) or reason not in ("baseline", "gate", "violations"):
            continue
        shadow["buckets"] += 1
        shadow["higher"] += int(row["rec"] > 4)
        shadow["reasons"][reason] = shadow["reasons"].get(reason, 0) + 1

    stats = dict(mode="shadow", shadow=shadow, challenged=0, passed=0, failed=0,
                 denied=0, allowed=0, verifyLimited=0, solveMsSum=0, solveMsCount=0,
                 listItems=0, detailItems=0, listBytes=0, detailBytes=0, statuses={},
                 possiblyTruncated=len(events) >= EVENT_CAP)
    for row in records(events):
        kind, status = row.get("kind"), row.get("status")
        if kind not in ("challenge", "verify", "list", "detail") or type(status) is not int or not 100 <= status <= 599:
            continue
        key = f"{kind}:{status}"
        stats["statuses"][key] = stats["statuses"].get(key, 0) + 1
        if kind == "challenge" and status == 200:
            stats["challenged"] += 1
        elif kind == "verify":
            if status == 200:
                stats["passed"] += 1
                ms = row.get("solveMs")
                if type(ms) is int and 0 <= ms <= 300000:
                    stats["solveMsCount"] += 1
                    stats["solveMsSum"] += ms
            elif status == 429:
                stats["verifyLimited"] += 1
            elif status in (400, 403):
                stats["failed"] += 1
        elif kind in ("list", "detail"):
            if status == 200:
                stats["allowed"] += 1
                count = row.get("count")
                if type(count) is int and count >= 0:
                    stats[kind + "Items"] += count
                size = row.get("bytes")
                if type(size) is int and size >= 0:
                    stats[kind + "Bytes"] += size
            elif status in (401, 403):
                stats["denied"] += 1

    proposal = agent.propose(POLICY, {"stats": stats})
    return {"day": day, "mode": "shadow", "stats": stats,
            "proposal": {k: proposal[k] for k in ("id", "createdAt", "brain", "changes", "findings", "rationale")}}

def command(*args):
    url = os.getenv("UPSTASH_REDIS_REST_URL") or os.environ["KV_REST_API_URL"]
    token = os.getenv("UPSTASH_REDIS_REST_TOKEN") or os.environ["KV_REST_API_TOKEN"]
    if not url.startswith("https://") or not token:
        raise ValueError("invalid storage configuration")
    req = urllib.request.Request(url.rstrip("/") + "/", data=json.dumps(args).encode(),
                                 headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=4) as response:
        return json.load(response)["result"]


def run(authorization, now, store):
    secret = os.getenv("CRON_SECRET", "").strip()
    if not secret or not hmac.compare_digest(authorization.encode(), ("Bearer " + secret).encode()):
        return 401
    if os.getenv("GATE_POLICY_MODE", "").strip().lower() == "off":
        return 204
    day = (now.astimezone(timezone.utc).date() - timedelta(days=1)).isoformat()
    try:
        shadow = store("HVALS", "dr:gatepolicy:shadow:" + day)
        events = store("LRANGE", "dr:powgate:events:" + day, 0, EVENT_CAP - 1)
        if not isinstance(shadow, list) or not isinstance(events, list):
            return 503
        report = make_report(day, shadow, events)
        result = store("SET", "dr:powgate:report:" + day, json.dumps(report), "EX", 14 * 86400)
        return 200 if result == "OK" else 503
    except Exception:
        # Never expose the store URL, auth headers or observations via a public error response.
        return 503


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        status = run(self.headers.get("Authorization", ""), datetime.now(timezone.utc), command)
        self.send_response(status)
        self.send_header("Cache-Control", "private, no-store")
        self.end_headers()
