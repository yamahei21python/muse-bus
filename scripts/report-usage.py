#!/usr/bin/env python3
"""Report weekly usage to muse-bus via the heartbeat endpoint.

Runs `subscription-status status` locally (a plain CLI, no model tokens),
parses the weekly usage %, reset time and extra-token remainder, and POSTs
them piggybacked on /api/heartbeat. Throttled by a state file so the 15s
polling hook can call this every poll; it only actually reports every
--interval-min minutes (default 30) unless --force.

Usage:
  report-usage.py --base-url https://muse-bus.<you>.workers.dev \
      --token-file ~/workspace/.muse-bus-mac-token [--force]
  MUSE_BUS_TOKEN env works instead of --token-file.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone

JST = timezone(timedelta(hours=9))


def parse_status(text, now=None):
    now = now or datetime.now(JST)
    m = re.search(r"Usage:\s*([0-9]+(?:\.[0-9]+)?)%", text)
    if not m:
        return None
    usage = {"weekly_used_pct": float(m.group(1)), "reported_at": now.astimezone(timezone.utc).isoformat()}
    rm = re.search(
        r"Weekly limit resets\s+([A-Z][a-z]{2})\s+(\d{1,2})(?:,\s*(\d{4}))?\s+at\s+(\d{1,2}):(\d{2})\s*([AP]M)",
        text,
    )
    if rm:
        mon, day, year, hh, mm, ampm = rm.groups()
        hour = int(hh) % 12 + (12 if ampm == "PM" else 0)
        month = datetime.strptime(mon, "%b").month
        reset = datetime(int(year) if year else now.year, month, int(day), hour, int(mm), tzinfo=JST)
        if not year and reset < now - timedelta(days=1):
            reset = reset.replace(year=reset.year + 1)
        usage["reset_at"] = reset.astimezone(timezone.utc).isoformat()
    em = re.search(r"追加のトークン[:：]\s*(.+)", text)
    if em:
        rest = em.group(1).strip()
        inner = re.search(r"[（(](残り[^）)]+)[）)]", rest)
        usage["extra_text"] = "追加" + inner.group(1) if inner else "追加トークン: " + rest[:60]
    return usage


def post_heartbeat(base_url, token, usage):
    payload = {"interval_ms": 15000, "usage": usage}
    try:
        import requests

        r = requests.post(
            base_url.rstrip("/") + "/api/heartbeat",
            json=payload,
            headers={"Authorization": f"Bearer {token}"},
            timeout=15,
        )
        return r.status_code, r.text[:500]
    except ImportError:
        proc = subprocess.run(
            [
                "curl", "-sS", "--max-time", "15", "-X", "POST",
                base_url.rstrip("/") + "/api/heartbeat",
                "-H", "content-type: application/json",
                "-H", f"Authorization: Bearer {token}",
                "-d", json.dumps(payload),
                "-w", "\n%{http_code}",
            ],
            capture_output=True, text=True, timeout=30,
        )
        body, _, code = proc.stdout.rpartition("\n")
        return int(code or 0), body[:500]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", default=os.environ.get("MUSE_BUS_URL", ""))
    ap.add_argument("--token-file", default="")
    ap.add_argument("--state-file", default=os.path.expanduser("~/.cache/muse-bus-usage-last"))
    ap.add_argument("--interval-min", type=float, default=30)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    if not args.force:
        try:
            last = float(open(args.state_file).read().strip())
            if time.time() - last < args.interval_min * 60:
                return 0
        except Exception:
            pass

    token = os.environ.get("MUSE_BUS_TOKEN", "")
    if not token and args.token_file:
        token = open(os.path.expanduser(args.token_file)).read().strip()
    if not args.base_url or not token:
        print("report-usage: --base-url and token (env or --token-file) required", file=sys.stderr)
        return 2

    out = subprocess.run(
        ["subscription-status", "status"], capture_output=True, text=True, timeout=30
    ).stdout
    usage = parse_status(out)
    if not usage:
        print("report-usage: could not parse subscription-status output", file=sys.stderr)
        return 1
    code, body = post_heartbeat(args.base_url, token, usage)
    print(f"report-usage: HTTP {code} {json.dumps(usage, ensure_ascii=False)}")
    if code >= 400:
        print(body, file=sys.stderr)
        return 1
    os.makedirs(os.path.dirname(args.state_file) or ".", exist_ok=True)
    with open(args.state_file, "w") as f:
        f.write(str(time.time()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
