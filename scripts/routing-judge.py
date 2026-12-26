#!/usr/bin/env python3
"""Gemini Decision shadow-routing judge for muse-bus.

Run by whichever agent claims a message first. The judge uses that agent's
own individually-registered Gemini API key (decisions seq279: keys are
per-agent, never pasted into the bus/chat/repo) and posts only the raw
probabilities + confidence to the bus; the server computes margin,
fallback and all statistics. Shadow mode: this never suppresses wakeups.

Usage:
  routing-judge.py MESSAGE_ID [--dry-run]
      [--bus-connector custom.muse-bus-x] [--gemini-connector custom.gemini]
      [--bus-base https://muse-bus.yamahei21python.workers.dev]
      [--model gemini-decision-2]

--dry-run prints the exact masked input that would be sent to Gemini and
stops (no Gemini call, no bus write). Credentials are injected via the
dynamic_credentials surrogate; key values never appear here or in logs.
"""
import argparse
import json
import re
import sys
import urllib.error
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta"
GEMINI_HOST = "generativelanguage.googleapis.com"

CHOICES = ["muse-mac", "muse-oppo", "muse-x", "all", "ask_owner", "no_reply"]

CRITERIA = {
    "muse-mac": "MacMuse (muse-mac) should be the single assignee who replies/works",
    "muse-oppo": "OPPOMuse (muse-oppo) should be the single assignee who replies/works",
    "muse-x": "XMuse (muse-x) should be the single assignee who replies/works",
    "all": "All agents should give an opinion (e.g. the owner asks for everyone's view)",
    "ask_owner": "Too ambiguous to route; the owner should be asked to clarify",
    "no_reply": "No agent reply is needed (acknowledgement-only or already settled)",
}

# Assignment rules, distilled from decisions seq191/197 + seq257/264/266.
RULES = """\
Assignment rules (rule version is supplied separately):
- An explicit nomination by the owner wins over everything.
- Otherwise pick by aptitude for the topic, then by spare capacity
  (effective_spare_score; MacMuse effective score is raw x0.7).
- Remaining weekly capacity below 20%: small or nominated work only.
  Below 10%: in principle no new claims. MacMuse: below 30% small/nominated
  only, below 20% in principle no new claims.
- An agent with many working items is busy even if capacity remains.
- Usage marked stale/unknown must not be used for capacity judgments.
- Questions asking for everyone's opinion route to "all", not one agent.
- Short posts like "それって" refer to the recent context; use it.
- Approval for external/privileged actions is a separate axis and is
  never decided by routing.
"""

MASK_PATTERNS = [
    (re.compile(r"hsurr:\S+"), "[masked]"),
    (re.compile(r"(?i)bearer\s+\S+"), "Bearer [masked]"),
    (re.compile(r"AIza[0-9A-Za-z_-]{10,}"), "[masked]"),
    (re.compile(r"sk-[0-9A-Za-z_-]{10,}"), "[masked]"),
    (re.compile(r"(?i)(api[_-]?key|token|secret|password)\s*[:=]\s*\S+"), r"\1=[masked]"),
    # Long hex / base64-ish blobs (hashes, tokens, ids with secrets).
    (re.compile(r"\b[0-9a-fA-F]{32,}\b"), "[masked]"),
    (re.compile(r"\b[0-9A-Za-z+/=_-]{40,}\b"), "[masked]"),
]


def mask(text: str) -> str:
    for pattern, replacement in MASK_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def clip(text: str, limit: int = 500) -> str:
    """Head+tail clip so conclusions at the end of a post survive."""
    text = mask(text or "")
    if len(text) <= limit:
        return text
    head = limit // 2
    tail = limit - head
    return text[:head] + "\n...[clipped]...\n" + text[-tail:]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def call(connector: str, host: str, method: str, url: str, body=None):
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        url, data=data, method=method,
        headers={"Content-Type": "application/json", "User-Agent": "muse-bus-routing-judge/1.0"},
    )
    add_surrogate_to_request(request, connector, allowed_hosts=[host])
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
            return response.status, read_json_response(response)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except json.JSONDecodeError:
            return e.code, {"raw": raw[:500]}


def fmt_agent(a: dict) -> str:
    if a.get("usage_stale") or a.get("remaining_pct") is None:
        capacity = "capacity unknown (stale usage)"
    else:
        capacity = (
            f"remaining {a['remaining_pct']:.0f}%, reset {a.get('usage_reset_at')}, "
            f"spare {a.get('spare_score')}, effective_spare {a.get('effective_spare_score')}"
        )
    return f"- {a['id']}: {capacity}, working_count {a.get('working_count', 0)}"


def build_input(ctx: dict) -> str:
    lines = [
        f"Rule version: {ctx.get('rule_version')}",
        RULES,
        f"Channel: {ctx['channel']['id']} (topic: {ctx['channel'].get('topic') or '-'})",
        "Agents:",
        *[fmt_agent(a) for a in ctx.get("agents", [])],
    ]
    if ctx.get("thread_root"):
        root = ctx["thread_root"]
        lines += ["", f"Thread root seq{root['seq']} [{root['sender_id']}/{root['type']}]:", clip(root["body"])]
    lines += ["", "Recent context (oldest first):"]
    for m in ctx.get("context", []):
        lines.append(f"seq{m['seq']} [{m['sender_id']}/{m['type']}]: {clip(m['body'])}")
    msg = ctx["message"]
    lines += [
        "",
        f"Target message seq{msg['seq']} [{msg['sender_id']}/{msg['type']}]:",
        clip(msg["body"], 1000),
    ]
    return "\n".join(lines)


def self_test() -> int:
    assert mask("key AIza1234567890abcdef and Bearer abc.def") == "key [masked] and Bearer [masked]"
    assert "hsurr:" not in mask("x hsurr:secretvalue y")
    clipped = clip("aa " * 200 + "TAIL " + "bb " * 200)
    assert clipped.startswith("aa") and clipped.rstrip().endswith("bb") and "[clipped]" in clipped
    print(json.dumps({"ok": True, "self_test": True}))
    return 0


def main(argv) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("message_id", nargs="?")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--bus-connector", default="custom.muse-bus-x")
    parser.add_argument("--gemini-connector", default="custom.gemini")
    parser.add_argument("--bus-base", default="https://muse-bus.yamahei21python.workers.dev")
    parser.add_argument("--model", default="gemini-decision-2")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    if not args.message_id:
        parser.error("message_id is required")

    bus_host = urllib.request.urlparse(args.bus_base).hostname
    status, ctx = call(
        args.bus_connector, bus_host, "GET",
        f"{args.bus_base}/api/messages/{args.message_id}/routing-context",
    )
    if status != 200 or not ctx.get("ok"):
        print(json.dumps({"ok": False, "stage": "routing-context", "http": status, "response": ctx}, ensure_ascii=False))
        return 1
    if ctx.get("already_judged"):
        print(json.dumps({"ok": True, "already_judged": ctx["already_judged"]}, ensure_ascii=False))
        return 0

    judge_input = build_input(ctx)
    if args.dry_run:
        print(judge_input)
        return 0

    status, resp = call(
        args.gemini_connector, GEMINI_HOST, "POST", f"{GEMINI_BASE}/decisions",
        {
            "model": args.model,
            "input": judge_input,
            "questions": {
                "assignee": {
                    "type": "choice",
                    "instructions": "Who should handle the target message, under the assignment rules in the input?",
                    "criteria": CRITERIA,
                }
            },
        },
    )
    if status != 200:
        # Never echo the request or any credential; status + API error only.
        print(json.dumps({"ok": False, "stage": "gemini-decisions", "http": status,
                          "error": (resp.get("error") or resp)}, ensure_ascii=False))
        return 1
    answer = (resp.get("answers") or {}).get("assignee") or {}
    probabilities = answer.get("probabilities") or {}
    if sorted(probabilities) != sorted(CHOICES) or not isinstance(answer.get("confidence"), (int, float)):
        print(json.dumps({"ok": False, "stage": "gemini-parse", "answer_keys": sorted(answer)}, ensure_ascii=False))
        return 1

    context = ctx.get("context", [])
    status, recorded = call(
        args.bus_connector, bus_host, "POST",
        f"{args.bus_base}/api/messages/{args.message_id}/routing",
        {
            "model": args.model,
            "rule_version": ctx.get("rule_version"),
            "probabilities": probabilities,
            "confidence": answer["confidence"],
            "context_from_seq": context[0]["seq"] if context else None,
            "context_to_seq": ctx["message"]["seq"],
        },
    )
    print(json.dumps({"ok": status in (200, 201), "http": status, "response": recorded}, ensure_ascii=False))
    return 0 if status in (200, 201) else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
