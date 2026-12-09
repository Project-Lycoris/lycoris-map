#!/usr/bin/env python3
"""Generate nginx geo-cn.conf from official APNIC delegated IPv4/IPv6 stats.

Maps mainland China (CN) public allocations plus loopback/RFC1918/private
ranges to `1`, and all other public IP addresses to `0`.

Refresh quarterly (or after major ISP reallocations):
    python3 backend/deploy/shanghai/update-cn-cidrs.py
Then validate with `nginx -t` inside the nginx container before reloading.
"""

from __future__ import annotations

import ipaddress
import os
import sys
import tempfile
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

APNIC_URL = "https://ftp.apnic.net/apnic/stats/apnic/delegated-apnic-latest"
PRIVATE_V4 = [
    "127.0.0.0/8",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "100.64.0.0/10",
]
PRIVATE_V6 = [
    "::1/128",
    "fc00::/7",
    "fe80::/10",
]


def parse_apnic(lines: list[str]) -> tuple[list[ipaddress.IPv4Network], list[ipaddress.IPv6Network]]:
    v4_nets: list[ipaddress.IPv4Network] = []
    v6_nets: list[ipaddress.IPv6Network] = []
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split("|")
        if len(parts) < 7:
            continue
        registry, cc, kind, start, value, _date, status = parts[:7]
        if registry != "apnic" or cc != "CN" or status not in ("allocated", "assigned"):
            continue
        if kind == "ipv4":
            count = int(value)
            first = ipaddress.IPv4Address(start)
            last = ipaddress.IPv4Address(int(first) + count - 1)
            v4_nets.extend(ipaddress.summarize_address_range(first, last))
        elif kind == "ipv6":
            v6_nets.append(ipaddress.IPv6Network(f"{start}/{int(value)}", strict=False))
    collapsed_v4 = list(ipaddress.collapse_addresses(v4_nets))
    collapsed_v6 = list(ipaddress.collapse_addresses(v6_nets))
    if len(collapsed_v4) < 1000 or len(collapsed_v6) < 100:
        raise RuntimeError(
            f"Unexpectedly small CN CIDR count (v4={len(collapsed_v4)}, v6={len(collapsed_v6)})"
        )
    return collapsed_v4, collapsed_v6


def main() -> int:
    out_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).with_name("geo-cn.conf")
    req = urllib.request.Request(APNIC_URL, headers={"User-Agent": "LycorisMaps-GeoSync/1.0"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        text = resp.read().decode("utf-8")
    v4_nets, v6_nets = parse_apnic(text.splitlines())

    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    lines = [
        f"# Generated from {APNIC_URL} on {stamp}",
        f"# Mainland China CIDRs: {len(v4_nets)} IPv4 + {len(v6_nets)} IPv6",
        "# Value 1 = mainland China or local/private address (stay on lycoris-map.cn).",
        "# Value 0 = non-China public IP (eligible to redirect to lycoris-map.com).",
        "geo $http_x_real_ip $lycoris_is_cn_ip {",
        "    default 0;",
        "",
        "    # Loopback and private ranges (healthchecks, local proxy)",
    ]
    for cidr in PRIVATE_V4 + PRIVATE_V6:
        lines.append(f"    {cidr} 1;")
    lines.append("")
    lines.append("    # APNIC CN IPv4")
    for net in v4_nets:
        lines.append(f"    {net} 1;")
    lines.append("")
    lines.append("    # APNIC CN IPv6")
    for net in v6_nets:
        lines.append(f"    {net} 1;")
    lines.append("}")
    lines.append("")

    payload = "\n".join(lines)
    fd, tmp_name = tempfile.mkstemp(prefix=".geo-cn.", suffix=".tmp", dir=out_path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, out_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    print(f"Wrote {out_path} ({len(v4_nets)} IPv4 + {len(v6_nets)} IPv6 CIDRs)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
