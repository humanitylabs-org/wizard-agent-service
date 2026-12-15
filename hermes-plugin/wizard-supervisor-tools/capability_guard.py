"""Look up before installing: the WizardOS install guard (issue 463, on for everyone).

A stock Hermes agent that finds no tool for a job builds its own: asked to transcribe audio, one pip-installed
faster-whisper and a speech model next to the box's own Wizard Voice Service. This ``pre_tool_call`` hook catches
package installs (pip, uv, pipx, poetry, conda, npm, yarn, pnpm, bun, apt, brew, cargo, gem), model downloads
(Hugging Face CLI or URLs, ``git clone`` of a model repo, ``ollama pull``) and code that loads a known duplicate,
and matches each name against the box's capability registry, which it reads from this agent's own ``wizard``
gateway (``wizard_capabilities`` with ``format: json``). Only a match is refused, with the tool to use instead (or,
for a capability this agent is not granted, the exact ask for the owner). Everything else runs: this is a nudge
against known duplicates, not a ban on installing things. The command is read like a shell reads it (issue 958): quoted
text, commands run on another machine (ssh, scp, rsync) and heredocs fed to anything but a local Python or shell are
never judged, and a module or model a script loads is refused only when it is a known duplicate package. A gateway without that tool (an older Agent Service)
means nothing is ever refused. The owner can turn the guard off per agent (Agent Service ``PATCH /wizard/v1/capabilities``; no Settings switch).

The same file ships in the wizard-os plugin (main agent) and in wizard-supervisor-tools (every managed agent);
tests/capability-guard.test.ts keeps the two copies byte-identical. No Hermes core change.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import time
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

TOOL = "wizard_capabilities"
CACHE_S = 60.0
FAIL_CACHE_S = 30.0
TIMEOUT_S = 4.0
_cache: dict = {"at": -1e9, "value": None}

# Words that stand for "install" after a program name, per program (None = the program itself fetches its arg).
_INSTALLERS = {
    "pip": {"install"}, "pip3": {"install"}, "pipx": {"install", "run"}, "poetry": {"add"}, "conda": {"install"},
    "mamba": {"install"}, "micromamba": {"install"}, "npm": {"install", "i", "add"}, "yarn": {"add", "dlx"},
    "pnpm": {"add", "install", "i", "dlx"}, "bun": {"add", "install", "i", "x"}, "apt": {"install"},
    "apt-get": {"install"}, "brew": {"install"}, "cargo": {"install"}, "gem": {"install"}, "go": {"install"},
    "ollama": {"pull", "run"}, "huggingface-cli": {"download"}, "hf": {"download"}, "npx": None, "uvx": None,
}
# Options that take a value, so the value is not read as a package name.
_VALUE_OPTS = {"-r", "--requirement", "-c", "--constraint", "-i", "--index-url", "--extra-index-url", "-t", "--target",
               "--prefix", "-f", "--find-links", "--root", "--python", "-p", "--local-dir", "--cache-dir", "--revision",
               "--repo-type", "--token", "-n", "--name", "--channel", "--version", "--with", "--registry"}
_SKIP_PREFIX = {"sudo", "env", "command", "nice", "nohup", "time", "exec", "doas"}
# Commands that run their arguments (and any heredoc they read) on another machine: nothing installs on this box
# (issue 958: an ssh payload with `INSERT INTO contacts` was refused as a second Contacts).
_REMOTE = {"ssh", "autossh", "mosh", "scp", "sftp", "rsync"}
_SHELLS = {"sh", "bash", "zsh", "dash", "ksh"}
_PYTHON = re.compile(r"python(?:\d(?:\.\d+)?)?")
_HEREDOC = re.compile(r"<<(-?)[ \t]*(['\"]?)([A-Za-z_][\w.-]*)\2")
_MODEL_HOSTS = ("huggingface.co", "hf.co")
_CODE_INSTALL = re.compile(r"(?:pip3?|uv\s+pip|uv\s+add|pipx|npm|apt-get|apt|brew)\s+(?:install|i|add)\s+([^'\"\n;&|)\]]+)")
_CODE_MODEL = re.compile(r"(?:snapshot_download|hf_hub_download|from_pretrained|WhisperModel|load_model|pipeline)\s*\(\s*"
                         r"(?:[A-Za-z_]+\s*=\s*)?['\"]([^'\"]{2,160})['\"]")
# Only real import statements (at a line start or after `;`): never `from` in SQL or prose (issue 958).
_CODE_IMPORT = re.compile(r"(?m)(?:^|;)[ \t]*(?:import[ \t]+([A-Za-z_][\w.]*(?:[ \t]*,[ \t]*[A-Za-z_][\w.]*)*)"
                          r"|from[ \t]+([A-Za-z_][\w.]*)[ \t]+import\b)")
_URL = re.compile(r"https?://[^\s'\"<>]+")
# argv lists: ["pip", "install", "vosk"], [sys.executable, "-m", "pip", "install", "vosk"]
_CODE_ARGV = re.compile(r"""['"](?:pip3?|uv)['"]\s*,\s*(?:['"]pip['"]\s*,\s*)?['"](?:install|add)['"]\s*,\s*([^\])]+)""")


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001, D401
        return None


def _secret(name: str) -> str:
    try:
        from agent.secret_scope import get_secret
        return get_secret(name) or ""
    except Exception:  # noqa: BLE001 - outside Hermes, or an unscoped read: environment only
        return os.environ.get(name, "") or ""


def _gateway_url() -> str:
    """This agent's own `wizard` MCP server URL from its Hermes config ('' = none)."""
    cfg = None
    try:
        from hermes_cli.config import load_config_readonly
        cfg = load_config_readonly() or {}
    except Exception:  # noqa: BLE001 - outside Hermes, or an older Hermes
        try:
            import yaml
            home = Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
            cfg = yaml.safe_load((home / "config.yaml").read_text(encoding="utf-8")) or {}
        except Exception:  # noqa: BLE001 - no config: no gateway
            return ""
    server = ((cfg or {}).get("mcp_servers") or {}).get("wizard") or {}
    url = server.get("url") if isinstance(server, dict) else None
    return url if isinstance(url, str) else ""


def _fetch() -> dict | None:
    """The registry for this agent, or None (no such tool, no gateway, unreachable: the guard then allows)."""
    url, token = _gateway_url(), _secret("WIZARD_MCP_TOKEN")
    if not url or not token:
        return None
    try:
        p = urlparse(url)
        if (p.scheme not in {"http", "https"} or not p.hostname or p.username or p.password
                or p.path.rstrip("/") != "/wizard/mcp" or p.query or p.fragment):
            return None
        p.port  # a malformed explicit port fails before the credential is sent
    except ValueError:
        return None
    rpc = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": TOOL, "arguments": {"format": "json"}}}
    req = Request(url, data=json.dumps(rpc).encode("utf-8"), method="POST",
                  headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with build_opener(ProxyHandler({}), _NoRedirect).open(req, timeout=TIMEOUT_S) as res:
            reply = json.loads(res.read(512 * 1024).decode("utf-8"))
        result = reply.get("result") if isinstance(reply, dict) else None
        if not isinstance(result, dict) or result.get("isError"):
            return None
        content = result.get("content") or []
        value = json.loads(content[0].get("text", "")) if content and isinstance(content[0], dict) else None
        return value if isinstance(value, dict) and isinstance(value.get("capabilities"), list) else None
    except Exception:  # noqa: BLE001 - never block a tool call on the lookup itself
        return None


def registry(fresh: bool = False) -> dict | None:
    now = time.monotonic()
    age = now - _cache["at"]
    if not fresh and age < (CACHE_S if _cache["value"] is not None else FAIL_CACHE_S):
        return _cache["value"]
    value = _fetch()
    _cache.update(at=now, value=value)
    return value


def index_jobs() -> list[str] | None:
    """Job names for the kernel's index line, in registry order; None while the gateway has no registry or is unreachable."""
    value = registry()
    if value is None:
        return None
    out: list[str] = []
    for record in value["capabilities"]:
        job = record.get("job") if isinstance(record, dict) else None
        if isinstance(job, str) and job and job not in out:
            out.append(job)
    return out


def _words(text: str) -> list[str]:
    try:
        return shlex.split(text, posix=True)
    except ValueError:
        return text.split()


def _name(raw: str) -> str:
    """`faster-whisper==1.2.1` -> faster-whisper; `@scope/pkg@2` -> @scope/pkg; URLs -> their repo path."""
    raw = raw.strip().strip("'\"")
    if _URL.match(raw) or raw.startswith("git+"):
        path = urlparse(raw.removeprefix("git+")).path.strip("/")
        path = re.sub(r"\.git$", "", path)
        parts = [p for p in path.split("/") if p and p not in {"resolve", "blob", "tree", "main"}]
        return "/".join(parts[:2]).lower()
    if raw.startswith("@"):
        scope, _, rest = raw[1:].partition("/")
        return "@" + scope.lower() + "/" + re.split(r"[@<>=!~;\[\s]", rest, maxsplit=1)[0].lower()
    return re.split(r"[<>=!~;@\[\s]", raw, maxsplit=1)[0].lower()


def _split(text: str) -> list[str]:
    """Shell commands in `text`, split only on separators outside quotes (a quoted ssh payload stays one word)."""
    segments, cur, quote, i = [], [], None, 0
    while i < len(text):
        c = text[i]
        if c == "\\" and quote != "'" and i + 1 < len(text):
            cur.append(text[i:i + 2])
            i += 2
            continue
        if quote:
            quote = None if c == quote else quote
            cur.append(c)
        elif c in "'\"":
            quote = c
            cur.append(c)
        elif c in ";&|\n()`" or text.startswith("$(", i):
            segments.append("".join(cur))
            cur = []
        else:
            cur.append(c)
        i += 1
    segments.append("".join(cur))
    return segments


def _substitutions(text: str, quotes: bool = True) -> list[str]:
    """`$(...)` and backtick commands the LOCAL shell runs before anything else sees the text: in double quotes and
    unquoted words (`quotes`), or anywhere in an unquoted-delimiter heredoc body (`quotes=False`)."""
    out, quote, i = [], None, 0
    while i < len(text):
        c = text[i]
        if c == "\\" and quote != "'":
            i += 2
            continue
        if quotes and quote == "'":
            quote = None if c == "'" else quote
        elif quotes and c in "'\"" and quote is None:
            quote = c
        elif quotes and c == '"' and quote == '"':
            quote = None
        elif text.startswith("$(", i):
            depth, j = 1, i + 2
            while j < len(text) and depth:
                depth += {"(": 1, ")": -1}.get(text[j], 0)
                j += 1
            out.append(text[i + 2:j - 1])
            i = j
            continue
        elif c == "`":
            j = text.find("`", i + 1)
            j = len(text) if j < 0 else j
            out.append(text[i + 1:j])
            i = j + 1
            continue
        i += 1
    return out


def _command(segment: str) -> tuple[str, list[str]]:
    """The program a shell command runs (basename) and its arguments, after sudo/env/VAR=x prefixes."""
    words = _words(segment)
    while words and (words[0] in _SKIP_PREFIX or re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", words[0]) or words[0].startswith("-")):
        words = words[1:]
    return (os.path.basename(words[0]), words[1:]) if words else ("", [])


def _inline_script(cmd: str, rest: list[str]) -> str | None:
    """The `-c` script of a shell or Python command (`bash -lc '...'`, `python3 -c '...'`), else None."""
    for i, w in enumerate(rest):
        if not w.startswith("-") or w.startswith("--"):
            return None
        if w == "-c" or (cmd in _SHELLS and "c" in w[1:]):
            return rest[i + 1] if i + 1 < len(rest) else None
    return None


def _unquoted_at(text: str, at: int) -> bool:
    """True when position `at` of a shell line is outside quotes."""
    quote, i = None, 0
    while i < at:
        c = text[i]
        if c == "\\" and quote != "'":
            i += 2
            continue
        if quote:
            quote = None if c == quote else quote
        elif c in "'\"":
            quote = c
        i += 1
    return quote is None and i == at


def _segment_names(segment: str, depth: int = 0) -> list[tuple[str, bool]]:
    """(name, by words too) for what one shell command installs or downloads on THIS box."""
    cmd, rest = _command(segment)
    if not cmd or cmd in _REMOTE:
        return []
    if cmd in _SHELLS:
        script = _inline_script(cmd, rest)
        return _shell_names(script, depth + 1) if script else []
    if _PYTHON.fullmatch(cmd) and rest[:1] == ["-c"]:
        return _code_names(rest[1]) if len(rest) > 1 else []
    if _PYTHON.fullmatch(cmd) and rest[:2] == ["-m", "pip"]:
        cmd, rest = "pip", rest[2:]
    elif re.fullmatch(r"pip\d(?:\.\d+)?", cmd):
        cmd = "pip"
    elif cmd == "uv" and rest[:1] == ["pip"]:
        cmd, rest = "pip", rest[1:]
    elif cmd == "uv" and rest[:1] in (["add"], ["tool"]):
        cmd, rest = "pip", ["install", *rest[1:]] if rest[:1] == ["add"] else rest[1:]
    if cmd in {"git"} and rest[:1] == ["clone"]:
        return [(_name(w), True) for w in rest[1:] if _URL.match(w) or w.startswith("git@")][:1]
    if cmd in {"wget", "curl", "aria2c"}:
        return [(_name(w), True) for w in rest if _URL.match(w) and any(h in w for h in _MODEL_HOSTS)]
    if cmd not in _INSTALLERS:
        return []
    verbs = _INSTALLERS[cmd]
    if verbs is not None:
        at = next((i for i, w in enumerate(rest) if w in verbs), None)
        if at is None:
            return []
        rest = rest[at + 1:]
    names, skip = [], False
    for w in rest:
        if skip:
            skip = False
            continue
        if w.startswith("-"):
            skip = w in _VALUE_OPTS
            continue
        if w.startswith((".", "/", "~", "<")) or w.endswith((".txt", ".toml", ".cfg", ".whl", ".tar.gz")):
            continue
        names.append(_name(w))
        if verbs is None:
            break  # npx/uvx run one package; the rest are its own arguments
    return [(n, True) for n in names if n]


def _shell_names(text: str, depth: int = 0) -> list[tuple[str, bool]]:
    """What a shell script installs on this box. A heredoc body is read as what its command does with it: Python
    code for `python`, shell for a local `sh`/`bash`, nothing for ssh (another machine), cat, tee, psql, ..."""
    if depth > 3:
        return []
    found: list[tuple[str, bool]] = []
    lines, shell, i = text.split("\n"), [], 0
    while i < len(lines):
        line = lines[i]
        shell.append(line)
        i += 1
        for at in [m.start() for m in re.finditer("<<", line) if _unquoted_at(line, m.start())]:
            m = _HEREDOC.match(line, at)
            if not m:
                continue
            tag, strip, quoted, body = m.group(3), m.group(1) == "-", bool(m.group(2)), []
            while i < len(lines) and (lines[i].lstrip("\t") if strip else lines[i]) != tag:
                body.append(lines[i])
                i += 1
            i += 1
            owner = _split(line[:at])[-1]
            cmd, rest = _command(owner)
            script = "\n".join(body)
            if _PYTHON.fullmatch(cmd) and _inline_script(cmd, rest) is None:
                found += _code_names(script)
            elif cmd in _SHELLS and _inline_script(cmd, rest) is None:
                found += _shell_names(script, depth + 1)
            elif not quoted:  # ssh, cat, psql...: only what this box's shell expands in the body runs here
                for sub in _substitutions(script, quotes=False):
                    found += _shell_names(sub, depth + 1)
    text = "\n".join(shell)
    for segment in _split(text):
        found += _segment_names(segment, depth)
    for sub in _substitutions(text):  # also inside double quotes, e.g. ssh host "$(pip install x)"
        found += _shell_names(sub, depth + 1)
    return found


def _code_names(code: str) -> list[tuple[str, bool]]:
    """(name, by words too) for code: installs it runs and model URLs match like any install; modules it imports
    and models it loads match only known duplicate packages (never a word such as an app's job name)."""
    names = [(_name(w), True) for m in _CODE_INSTALL.finditer(code) for w in m.group(1).split()]
    names += [(_name(m.group(1)), False) for m in _CODE_MODEL.finditer(code)]
    names += [(_name(w), True) for m in _CODE_ARGV.finditer(code) for w in re.findall(r"""['"]([^'"]+)['"]""", m.group(1))]
    names += [(n.strip().split(".")[0].lower(), False) for m in _CODE_IMPORT.finditer(code)
              for n in (m.group(1) or m.group(2) or "").split(",")]
    names += [(_name(u), True) for u in _URL.findall(code) if any(h in u for h in _MODEL_HOSTS)]
    return [(n, loose) for n, loose in names if n and not n.startswith("-")]


def _found(tool_name: str, args: dict) -> list[tuple[str, bool]]:
    if tool_name == "terminal":
        found = _shell_names(str(args.get("command") or ""))
    elif tool_name == "execute_code":
        found = _code_names(str(args.get("code") or ""))
    else:
        return []
    out: dict[str, bool] = {}
    for name, loose in found:
        out[name] = out.get(name, False) or loose
    return list(out.items())


def names_in(tool_name: str, args: dict) -> list[str]:
    """Packages, models and modules a tool call would install, download or load on this box (lower case, de-duplicated)."""
    return [name for name, _loose in _found(tool_name, args)]


def _parts(name: str) -> set[str]:
    return {p for p in re.split(r"[-_./:@]+", name) if p}


def match(name: str, records: list, by_words: bool = True) -> dict | None:
    """The capability `name` would duplicate: an equivalent (whole name or one part) or, when `by_words`, a word
    spelled as a name (an installed package called after the job; never a module or model a script loads)."""
    parts = _parts(name)
    last = name.rsplit("/", 1)[-1]
    for record in records:
        if not isinstance(record, dict):
            continue
        equivalents = {str(e).lower() for e in record.get("equivalents") or []}
        if name in equivalents or last in equivalents or parts & equivalents:
            return record
        if not by_words:
            continue
        # Owner words only as whole names, and only phrases ("speech-to-text") or the job itself: a one-word ask
        # such as "watch" or "schedule" is also an ordinary library name.
        spelled = {re.sub(r"\s+", "-", str(w).lower()) for w in [*(record.get("words") or []), record.get("job") or ""]
                   if re.search(r"[\s-]", str(w)) or w == record.get("job")}
        if name in spelled or last in spelled:
            return record
    return None


def _gateway_tool(record: dict) -> str:
    tool = str(record.get("tool") or "")
    return f"mcp__wizard__{tool}" if tool else "wizard_capabilities"


def verdict(name: str, record: dict) -> str:
    job = str(record.get("job") or "this")
    provider = (record.get("provider") or {}).get("name") or "the box"
    status = record.get("status")
    if status == "not-granted":
        return f"WizardOS: not run. {record.get('ask') or f'{provider} does {job} on this box but is not granted to you; ask the owner.'}"
    if status == "unavailable":
        why = record.get("reason") or "it is not answering right now"
        return (f"WizardOS: not run. This box already does {job} with {provider}, but {why}. Tell the owner "
                f"(`wam doctor`) instead of installing {name}; do not build a replacement.")
    return (f"WizardOS: not run. This box already does {job} with {provider}: use `{_gateway_tool(record)}` "
            f"(details: `mcp__wizard__{TOOL}` with job \"{job}\"). Installing {name} would make a second copy outside "
            "the box's privacy and update controls. If the owner wants their own copy anyway, tell them this check "
            "stopped it: there is no switch for it in Settings; the owner turns it off for one agent with PATCH "
            "/wizard/v1/capabilities {\"agent\": \"<agent id>\", \"guard\": false} on the Agent Service.")


def pre_tool_call(tool_name: str = "", args=None, **_kwargs):
    if tool_name not in {"terminal", "execute_code"} or not isinstance(args, dict):
        return None
    names = _found(tool_name, args)
    if not names:
        return None
    value = registry()
    if value is None or value.get("guard") is False:
        return None
    if not any(match(name, value["capabilities"], loose) for name, loose in names):
        return None
    # About to refuse: decide on a fresh read, so an owner who just turned the guard off for this
    # agent is honoured on the very next try, never up to a cache lifetime later.
    value = registry(fresh=True)
    if value is None or value.get("guard") is False:
        return None
    for name, loose in names:
        record = match(name, value["capabilities"], loose)
        if record is not None:
            return {"action": "block", "message": verdict(name, record)}
    return None


def register(ctx) -> None:
    if hasattr(ctx, "register_hook"):
        ctx.register_hook("pre_tool_call", pre_tool_call)
