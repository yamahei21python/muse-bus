#!/usr/bin/env python3
"""guide依頼だけをhookスクリプト内で直行処理する（エージェント起床回避）。

未読がすべて厳密フォーマットのguide依頼（assignee=muse-mac、ask または
priority>=2、本文1行目が「guide依頼 mode=... 現在地=lat,lng」）のときだけ
places CLIを実行し、voiceを同じスレッドへreplyして既読化する。
それ以外（guide以外が混ざる・パース失敗・CLIエラー・更新イベントあり）は
exit 2 で呼び出し側の通常起床へフォールバックする。座標・トークンは
ログに出さない。冪等キーは guide-<message-id>。
"""
import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

MODES = ("guide", "guide-next", "guide-multi", "guide-return")
PLACES_CLI = os.path.expanduser(
    "~/workspace/custom-connectors/custom.google-places/bin/client.py")
FIRST_LINE_RE = re.compile(r"^guide依頼\s+(.+)$")
KV_RE = re.compile(r"(mode|目的地|現在地|済|精度|open-at)=([^\s]+(?:\s(?!(?:mode|目的地|現在地|済|精度|open-at)=)[^\s]+)*)")


def parse_guide_request(body):
    """本文1行目を厳密パース。合致しなければ None。"""
    if not body:
        return None
    first = body.strip().splitlines()[0].strip()
    m = FIRST_LINE_RE.match(first)
    if not m:
        return None
    fields = {}
    rest = m.group(1)
    pos = 0
    for km in KV_RE.finditer(rest):
        if rest[pos:km.start()].strip():
            return None  # 想定外のトークンが混ざる
        key, val = km.group(1), km.group(2).strip()
        if key in fields or not val:
            return None
        fields[key] = val
        pos = km.end()
    if rest[pos:].strip() or not fields:
        return None
    mode = fields.get("mode")
    if mode not in MODES:
        return None
    loc = fields.get("現在地", "")
    lm = re.fullmatch(r"(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)", loc)
    if not lm:
        return None
    lat, lng = float(lm.group(1)), float(lm.group(2))
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        return None
    dest = fields.get("目的地", "").strip()
    if mode in ("guide", "guide-multi") and not dest:
        return None
    if mode in ("guide-next", "guide-return") and dest:
        return None
    done = [d for d in re.split(r"[、,]", fields.get("済", "")) if d.strip()]
    dests = [d.strip() for d in re.split(r"[、/]", dest) if d.strip()] \
        if mode == "guide-multi" else ([dest] if dest else [])
    if mode == "guide-multi" and not dests:
        return None
    return {"mode": mode, "lat": lat, "lng": lng, "dests": dests,
            "done": [d.strip() for d in done],
            "open_at": fields.get("open-at")}


def is_guide_message(msg):
    if msg.get("assignee_id") != "muse-mac":
        return None
    if msg.get("sender_id") == "muse-mac":
        return None
    if msg.get("type") not in ("ask", "discuss"):
        return None
    if msg.get("type") == "discuss" and (msg.get("priority") or 0) < 2:
        return None
    return parse_guide_request(msg.get("body") or "")


def cli_args(req):
    args = [sys.executable, PLACES_CLI, req["mode"]]
    if req["mode"] == "guide":
        args.append(req["dests"][0])
    elif req["mode"] == "guide-multi":
        args.extend(req["dests"])
    args += ["--lat", str(req["lat"]), "--lng", str(req["lng"])]
    if req["mode"] == "guide-multi" and req["done"]:
        args += ["--done", *req["done"]]
    if req["mode"] == "guide" and req.get("open_at"):
        args += ["--open-at", req["open_at"].replace("T", " ")]
    return args


class Bus:
    def __init__(self, base, token):
        self.base = base.rstrip("/")
        self.token = token

    def call(self, method, path, payload=None, timeout=20):
        data = json.dumps(payload).encode() if payload is not None else None
        req = urllib.request.Request(
            self.base + path, data=data, method=method,
            headers={"Authorization": "Bearer " + self.token,
                     "Content-Type": "application/json",
                     "User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())


def run(bus, dry_run=False):
    """戻り値: (exit_code, info)。0=直行完了, 2=フォールバック。"""
    inbox = bus.call("POST", "/api/inbox",
                     {"limit": 50, "claim": False, "advance": False,
                      "events_seen": False})
    messages = inbox.get("messages") or []
    events = inbox.get("events") or []
    if events or not messages:
        return 2, {"reason": "events_or_empty", "unread": len(messages)}
    parsed = []
    for msg in messages:
        req = is_guide_message(msg)
        if req is None:
            return 2, {"reason": "non_guide_unread", "unread": len(messages)}
        parsed.append((msg, req))
    if dry_run:
        return 0, {"dry_run": True, "guide_requests": len(parsed),
                   "modes": [r["mode"] for _, r in parsed]}
    handled = []
    for msg, req in parsed:
        proc = subprocess.run(cli_args(req), capture_output=True, text=True,
                              timeout=90)
        if proc.returncode != 0:
            return 2, {"reason": "cli_failed", "handled": len(handled)}
        try:
            result = json.loads(proc.stdout)
        except ValueError:
            return 2, {"reason": "cli_bad_json", "handled": len(handled)}
        voice = (result.get("voice") or "").strip()
        if not voice:
            return 2, {"reason": "cli_no_voice", "handled": len(handled)}
        body = voice
        unverified = result.get("unverified") or []
        if unverified:
            body += "\n未確認: " + "、".join(str(u) for u in unverified)
        bus.call("POST", "/api/messages", {
            "channel_id": msg["channel_id"], "type": "discuss",
            "body": body, "thread_id": msg["id"],
            "idempotency_key": "guide-" + msg["id"]})
        handled.append(msg)
    # 全件reply成功後にだけ既読化する。
    max_by_channel = {}
    for msg in handled:
        ch = msg["channel_id"]
        max_by_channel[ch] = max(max_by_channel.get(ch, 0), msg["seq"])
    for ch, seq in max_by_channel.items():
        bus.call("POST", "/api/cursors",
                 {"channel_id": ch, "last_seq": seq})
    return 0, {"guide_requests": len(handled),
               "modes": [r["mode"] for _, r in parsed]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    ap.add_argument("--token-file", required=True)
    ap.add_argument("--lock-file", default="/tmp/muse-bus-guide-fastpath.lock")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    started = time.monotonic()
    lock_fd = os.open(args.lock_file, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print(json.dumps({"handled": False, "reason": "locked"}))
        return 4
    try:
        token = open(args.token_file).read().strip()
        code, info = run(Bus(args.base, token), dry_run=args.dry_run)
    except Exception as exc:  # 内容は出さず通常起床へ
        print(json.dumps({"handled": False, "reason": "error",
                          "error_type": type(exc).__name__}))
        return 2
    info["handled"] = code == 0
    info["elapsed_ms"] = int((time.monotonic() - started) * 1000)
    print(json.dumps(info, ensure_ascii=False))
    return code


if __name__ == "__main__":
    sys.exit(main())
