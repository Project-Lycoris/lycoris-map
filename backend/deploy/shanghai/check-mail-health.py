#!/usr/bin/env python3
"""Summarize one chronological window of Lycoris tracing logs on stdin.

Exit 0 for normal or idle traffic, 1 for provider degradation, 2 for repeated
HTTP 503 responses, 3 for missing or unrecognized input. No network access.
"""

from __future__ import annotations

import json
import re
import sys
from collections.abc import Iterable

ANSI = re.compile(rb"\x1b\[[0-9;]*m")
POST = re.compile(rb'\bmethod="?POST"?(?=[\s}]|$)')
ROUTE = re.compile(rb'\broute="?/api/auth/email-code"?(?=[\s}]|$)')
STATUS = re.compile(rb'\bstatus="?(\d{3})"?(?=[\s}]|$)')
SES = re.compile(rb'\bprovider="?tencent_ses"?(?=[\s}]|$)')
SMTP = re.compile(rb'\bprovider="?smtp"?(?=[\s}]|$)')
SES_EVENTS = {
    b"verification switching to SMTP": "ses_fallback",
    b"verification delivery unconfirmed": "ses_unknown",
    b"verification rejected": "ses_rejected",
    b"verification accepted": "ses_accepted",
}


def summarize(lines: Iterable[bytes]) -> tuple[int, dict]:
    # Keep only fixed counters. Never emit raw lines, request IDs or stage values.
    counts = dict.fromkeys(SES_EVENTS.values(), 0)
    counts.update(smtp_failed=0, http_ok=0, http_429=0, http_503=0, http_other=0, peak_503=0)
    recognized = False
    streak = 0
    for raw in lines:
        if b"request completed" not in raw and b"verification " not in raw:
            continue
        line = ANSI.sub(b"", raw)
        if b"request completed" in line:
            status = STATUS.search(line)
            if not status or b"http.request" not in line:
                continue
            recognized = True
            if not POST.search(line) or not ROUTE.search(line):
                continue
            code = int(status[1])
            if code == 503:
                counts["http_503"] += 1
                streak += 1
                counts["peak_503"] = max(streak, counts["peak_503"])
            elif 200 <= code < 300:
                counts["http_ok"] += 1
                streak = 0
            else:
                # Bad input and cooldowns never demonstrate a recovered provider.
                counts["http_429" if code == 429 else "http_other"] += 1
        elif SES.search(line):
            for message, field in SES_EVENTS.items():
                if message in line:
                    counts[field] += 1
                    recognized = True
                    break
        elif SMTP.search(line) and b"verification delivery failed" in line:
            counts["smtp_failed"] += 1
            recognized = True

    ses_issues = counts["ses_fallback"] + counts["ses_rejected"] + counts["ses_unknown"]
    if not recognized:
        status, level = 3, "unknown_input"
    elif counts["peak_503"] >= 2:
        status, level = 2, "repeated_503"
    elif ses_issues >= 3 or counts["smtp_failed"] >= 3:
        status, level = 1, "provider_degraded"
    else:
        status, level = 0, "below_threshold" if any(counts.values()) else "idle"
    return status, {"level": level, **counts}


def self_test() -> None:
    route = b"http.request{request_id=test method=POST route=/api/auth/email-code}"
    completed = route + b": lycoris_backend::http: request completed status="
    failed = completed + b"\x1b[0m503 elapsed_ms=10006"
    ok = completed + b"200"
    other = failed.replace(b"email-code", b"email-code-extra")
    switch = b'verification switching to SMTP provider="tencent_ses" stage="tls"'
    unknown = b'verification delivery unconfirmed provider=tencent_ses'
    policy = b'verification rejected provider="tencent_ses"'
    smtp = b'verification delivery failed provider="smtp"'
    assert summarize([])[0] == 3
    assert summarize([b"unrecognized"])[0] == 3
    assert summarize([other, failed.replace(b"POST", b"GET")])[1]["level"] == "idle"
    assert summarize([failed, ok, failed])[0] == 0
    assert summarize([switch, policy, unknown, ok])[0] == 1
    assert summarize([smtp] * 3)[0] == 1
    result, summary = summarize([failed, completed + b"429", other, failed, ok] + [switch] * 3)
    assert result == 2 and summary["peak_503"] == 2 and summary["http_429"] == 1
    assert summary["http_ok"] == 1 and summary["http_503"] == 2
    assert summary["ses_fallback"] == 3
    noisy = switch + b" test@example.invalid 123456 secret=synthetic"
    assert summarize([noisy]) == summarize([switch])


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        self_test()
        print("mail health checks passed")
    elif sys.argv[1:]:
        sys.exit("Usage: check-mail-health.py [--self-test]")
    else:
        code, summary = summarize(sys.stdin.buffer)
        print(json.dumps(summary, sort_keys=True))
        sys.exit(code)
