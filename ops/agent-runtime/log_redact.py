#!/usr/bin/env python3
"""Takes secrets out of log lines before an agent reads them (box_status.py, wizard-agent-service#1063).

Three nets, each for what the others miss: the exact values of the keys this box and that container hold, the shapes
and names secrets are written with, and any long run of characters that looks random. A harmless word may go too; that
is the right way round. The number of lines never changes.
"""
from __future__ import annotations

import math
import re
from collections import Counter

GONE = "[redacted]"
_NAME = (r"(?:token|secret|(?:(?<![a-z])|db|smtp|user|admin|mysql)pass(?:wd|word|phrase|code)?|passw(?:or)?d|pwd|pw(?![a-z])|jwt|api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|"
         r"signing[_-]?key|encryption[_-]?key|auth[_-]?key|credentials?|authorization|cookie|session[_-]?(?:id|key)|signature|"
         r"\bauth|\botp|\bpin|\bkey)(?:[_-](?:base|value|hash|plain|primary|secondary|current|previous|old|new|id|v?\d+)(?![a-z0-9]))*")
SECRET_NAME = re.compile(rf"(?:{_NAME}|(?:^|_)key)$", re.I)
_Q = r"\\*[\"']"   # a quote, also an escaped one inside a quoted JSON text

_PEM = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|\Z)", re.S)
_RULES = [
    # the rest of the line: `Authorization: Basic ...`, `Cookie: a=b; c=d`, a phrase of words
    (re.compile(rf"(?i)((?:authorization|cookie|mnemonic|(?:seed|recovery)[_ -]?phrase){_Q}?[ \t]*[:=][ \t]*{_Q}?)[^\r\n\"']+"), rf"\1{GONE}"),
    (re.compile(r"(?i)\b(bearer|basic|digest)[ \t]+[A-Za-z0-9._~+/=-]{6,}"), rf"\1 {GONE}"),
    (re.compile(r"(?i)\b([a-z][a-z0-9+.-]{0,20}://)[^/\s@\"']+@"), rf"\1{GONE}@"),
    (re.compile(r"(?i)([?&#](?:code|sig|ticket|invite|state|jwt|hash)=)[^&#\s\"'<>]+"), rf"\1{GONE}"),
    (re.compile(r"(?i)\b((?:login|controlplane)\.tailscale\.com/)[^\s\"'<>]+"), rf"\1{GONE}"),
    (re.compile(r"(?i)\b(hooks\.slack\.com/services/|discord(?:app)?\.com/api/webhooks/)[^\s\"'<>]+"), rf"\1{GONE}"),
    # name: "value" and name=value, also inside escaped JSON; the quoted value first, so one with spaces goes whole
    (re.compile(rf"(?i)({_NAME}{_Q}?[ \t]*(?:=>|[:=])[ \t]*)({_Q})(?:(?!\2)(?:\\+.|.))*(?:\2|$)", re.M), rf"\1\2{GONE}\2"),
    (re.compile(rf"(?i)({_NAME}{_Q}?[ \t]*(?:=>|[:=])[ \t]*)(?!\\*[\"'\[{{])[^\s,;&\"'}}\])]+"), rf"\1{GONE}"),
    (re.compile(rf"(?i)((?<![\w-])--?[\w-]{{0,40}}{_NAME}[ \t]+)(?!-)[^\s]+"), rf"\1{GONE}"),
    (re.compile(r"(?i)\b((?:password|passcode|passphrase|token|otp|pin|(?:verification|login|one-time|security|confirmation) code)[ \t]+(?:is|was)[ \t]+)\S+"), rf"\1{GONE}"),
    (re.compile(r"(?i)\b((?:password|passcode|otp|pin)[ \t]*:?[ \t]+)(?=\S*\d)\S{4,}"), rf"\1{GONE}"),
    (re.compile(r"(?i)\b(code[ \t]*:?[ \t]+)(?=\S*\d)[A-Za-z0-9-]{6,}"), rf"\1{GONE}"),
    (re.compile(r"\b([Cc]ode(?: is)?[ \t]*:?[ \t]+)[A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+"), rf"\1{GONE}"),
    (re.compile(r"\b(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox[abeprs]|xapp|tskey|shpat|whsec|hf|npm|dop_v1|nsec1|AKIA|ASIA|AIza|ya29)[-_.A-Za-z0-9]{10,}"), GONE),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)*"), GONE),
    (re.compile(r"\b\d{6,12}:[A-Za-z0-9_-]{30,}"), GONE),   # a Telegram bot's key
]
_UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.I)
_HEX = re.compile(r"(?<![A-Za-z0-9])([0-9a-f]{7})[0-9a-f]{17,}(?![A-Za-z0-9])", re.I)
_RUN = re.compile(r"[A-Za-z0-9_+-]{20,}={0,2}")
_SLASHED = re.compile(r"(?<![A-Za-z0-9_+=/.-])[A-Za-z0-9+/=]{32,}")
_CONTROL = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]")


def clean(line: str) -> str:
    """One line of plain text: no colours, no control characters, nothing that could start another line."""
    return _CONTROL.sub("", line.replace("\n", " "))


def secret_values(doc, every: bool = False) -> list[str]:
    """The secret values in a container's environment (by name) or in a WizardOS key file (`every`: also text there
    that only looks like a key, under any name)."""
    out: list[str] = []
    for name, value in (doc.items() if isinstance(doc, dict) else enumerate(doc) if isinstance(doc, list) else ()):
        if isinstance(value, (dict, list)):
            out += secret_values(value, every)
        elif isinstance(value, str) and len(value) >= 8 and not value.startswith(("/", "http://", "https://")) \
                and (SECRET_NAME.search(str(name)) or (every and len(value) >= 12 and re.search(r"\d", value))):
            # A key over several lines may also be printed a line at a time.
            out += [value, *(line for line in value.splitlines() if "\n" in value and len(line) >= 12)]
        if isinstance(value, str) and (inside := re.match(r"[a-z][a-z0-9+.-]*://[^/\s:@]*:([^/\s@]{6,})@", value)):
            out.append(inside[1])
    return out


def _entropy(text: str) -> float:
    return -sum(n / len(text) * math.log2(n / len(text)) for n in Counter(text).values())


def _random(match: re.Match) -> str:
    """A run that reads like a key: upper, lower and digits mixed, or a long unbroken lower-case one full of digits."""
    run = match[0]
    if _UUID.search(run):
        return run
    upper, lower, digits = (sum(f(c) for c in run) for f in (str.isupper, str.islower, str.isdigit))
    if upper and lower and digits and _entropy(run) >= 3.5:
        return GONE
    unbroken = max((len(part) for part in re.split(r"[-_]", run)), default=0)
    return GONE if unbroken >= 24 and digits >= 3 and (upper or lower) else run


def redact(text: str, known=()) -> str:
    for value in sorted(set(known), key=len, reverse=True):
        text = text.replace(value, GONE + "\n" * value.count("\n"))
    text = _PEM.sub(lambda m: GONE + "\n" * m[0].count("\n"), text)
    for pattern, put in _RULES:
        text = pattern.sub(put, text)
    text = _HEX.sub(r"\1…", text)   # a commit or an image stays recognisable
    text = _SLASHED.sub(lambda m: GONE if re.search(r"[A-Z]", m[0]) and re.search(r"[a-z]", m[0]) and re.search(r"\d", m[0]) and _entropy(m[0]) >= 4.5 else m[0], text)
    return _RUN.sub(_random, text)
