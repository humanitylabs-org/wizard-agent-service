"""WizardOS kernel + pointer skills (Python twin of server/agent-bridge.mjs).

The kernel is fixed text (no app list); discovery is the wizard-job-* pointer skills, which this
module can also write from ~/.wizard-os/apps.json when the Agent Service is down. Keep this file and agent-bridge.mjs in lockstep: tests/agent-bridge.test.ts renders both
from the same fixtures and requires byte-identical output.
"""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path

MCP_SERVER_NAME = "wizard"
META_TOOL = "wizard_apps"
CAPABILITY_TOOL = "wizard_capabilities"
_CAPABILITY_SLOT = "\u0000capabilities"
KERNEL_LIMIT = 1300
JOB_SKILL_PREFIX = "wizard-job-"
JOB_MAP_LINES = 12
DEFAULT_FILES_ROOT = "~/runtipi/media"
JOB_STAMP = ".wizard-jobs"
SKIP_PROVIDES = {"shell", "agent-service", "agent"}
# Everyday jobs whose owner words differ from the job id (wizard-os issue 800). Twin of JOB_ASKS in
# server/agent-bridge.mjs: same text, same order.
JOB_ASKS = {
    "messaging": {
        "ask": "to draft, write, reply to or message anyone (WhatsApp, LINE, Telegram, Instagram, Slack, Signal); "
               "save it as a draft in the app, never only in chat",
        "map": "messaging, drafting a message (save it as a draft there, never only in chat)",
        "rule": "Draft a message = save it with the app's draft tool (a draft in an existing chat, or start one for a new "
                "number, LINE ID or @username). Text in chat is not a draft.",
        "tools": ["create_draft", "start_draft", "update_draft", "list_chats", "read_thread"],
    },
    "feedback": {
        "ask": "to report a bug or something broken in Wizard, or asks for a feature, an idea or how his feedback is doing; "
               "file it with the Feedback app, never only in chat",
        "map": "feedback, reporting a bug or asking for a feature (file it there, never only in chat)",
        "rule": "Bug or feature = file it with the app's send tool (his words plus useful context, no private content), then "
                "tell the owner he can check its status in Feedback any time.",
        "tools": ["feedback_send", "feedback_list", "feedback_get"],
    },
}
_CTRL = re.compile(r"[\u0000-\u001f\u007f]")
_WS = re.compile(r"\s+")
_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
_JOB = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")


def _clean(value, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return _WS.sub(" ", _CTRL.sub(" ", value)).strip()[:limit]


def os_home() -> Path:
    return Path(os.environ.get("WIZARD_OS_HOME") or Path.home() / ".wizard-os").expanduser()


def tool_prefix(app_id: str) -> str:
    return re.sub(r"[^A-Za-z0-9_]", "_", str(app_id or ""))


def job_words(job: str) -> str:
    text = _clean(re.sub(r"[-_]+", " ", str(job or "")), 60)
    return re.sub(r"^short form ", "short-form ", text)


def read_registry(path: Path | None = None) -> dict | None:
    path = path or os_home() / "apps.json"
    try:
        if path.stat().st_size > 2 * 1024 * 1024:
            return None
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def bridge_apps(registry: dict | None, mcp_address: str = "url") -> list[dict]:
    out, seen = [], set()
    for app in (registry or {}).get("apps") or []:
        if not isinstance(app, dict):
            continue
        app_id = _clean(app.get("id"), 64)
        if not app_id or not _ID.match(app_id) or app_id in seen:
            continue
        provides = [_clean(v, 40) for v in app.get("provides") or [] if _clean(v, 40)]
        if any(p in SKIP_PROVIDES for p in provides):
            continue
        mcp = app.get("mcp")
        if not isinstance(mcp, dict):
            mcp = {}
        url = (mcp.get("internal") or mcp.get("url")) if mcp_address == "internal" else (mcp.get("url") or mcp.get("internal"))
        url = _clean(url, 300)
        if not url or not re.match(r"^https?://", url):
            continue
        seen.add(app_id)
        skill = app.get("skill")
        out.append({
            "id": app_id, "prefix": tool_prefix(app_id), "name": _clean(app.get("name"), 60) or app_id,
            "summary": _clean(app.get("summary"), 200), "status": _clean(app.get("status"), 24) or "unknown",
            "jobs": [p for p in provides if p not in SKIP_PROVIDES],
            "skill": skill if isinstance(skill, str) and skill and ".." not in skill else "",
            "address": re.sub(r"^(https?://[^/]+).*$", r"\1", url),
        })
    return sorted(out, key=lambda a: a["id"])


def agent_tool_name(prefix: str, tool: str, harness: str = "hermes") -> str:
    base = f"{prefix}__{tool}"
    return f"mcp__{MCP_SERVER_NAME}__{base}" if harness == "hermes" else base


def job_skill_name(job: str) -> str:
    return f"{JOB_SKILL_PREFIX}{job}"


def _jobs_of(apps: list[dict]) -> list[tuple[str, list[dict]]]:
    by_job: dict[str, list[dict]] = {}
    for app in apps:
        for job in app["jobs"]:
            if _JOB.match(job):
                by_job.setdefault(job, []).append(app)
    return sorted(by_job.items())


def _map_jobs(apps: list[dict]) -> list[tuple[str, list[dict]]]:
    jobs = _jobs_of(apps)
    # JOB_ASKS order (messaging leads), then the rest in name order; same as mapJobs in server/agent-bridge.mjs.
    return [j for ask in JOB_ASKS for j in jobs if j[0] == ask] + [j for j in jobs if j[0] not in JOB_ASKS]


def _job_tools(job: str, tools: list) -> list:
    want = (JOB_ASKS.get(job) or {}).get("tools") or []

    def rank(tool) -> int:
        name = tool if isinstance(tool, str) else str((tool or {}).get("name") or "")
        return next((i for i, w in enumerate(want) if name == w or name.endswith(f"_{w}")), len(want))

    return sorted(tools, key=rank)


def capability_index(jobs, budget: int) -> str:
    """Twin of agent-bridge.mjs capabilityIndex: job names joined with ', ' within `budget`, cut ones end in '…'."""
    names = list(dict.fromkeys(w for w in (job_words(j) for j in (jobs or [])) if w))
    out = ""
    for i, name in enumerate(names):
        nxt = f"{out}, {name}" if out else name
        more = len(", …") if i < len(names) - 1 else 0
        if len(nxt) + more > budget:
            return f"{out}, …" if out else "…"
        out = nxt
    return out or "see the tool"


def render_kernel(apps: list[dict] | None = None, harness: str = "hermes",
                  files_root: str = DEFAULT_FILES_ROOT, job_map: bool = False, skills_index: bool | None = None,
                  capabilities: list[str] | None = None) -> str:
    """Twin of agent-bridge.mjs renderKernel: FIXED text, no per-app list unless job_map."""
    apps = apps or []
    hermes = harness == "hermes"
    pointers = hermes and skills_index is not False
    meta = f"mcp__{MCP_SERVER_NAME}__{META_TOOL}" if hermes else META_TOOL
    name = f"mcp__{MCP_SERVER_NAME}__<app>__<tool>" if hermes else "<app>__<tool>"
    id_note = " (<app> = app id, - as _)"
    text = [
        "WizardOS: you are the owner's agent on this box. Its apps do jobs for them.",
        *(["To build, port, redesign or modify an app for WizardOS, first load `wizard-builder` with skill_view; follow its coding and wam workflow.",
           "Help, reminders, tips: load `wizard-guide`."] if hermes else []),
        f"Files root: {files_root}; app tool paths are relative to it.",
        "When a request matches a wizard-job-<job> skill in your skills:" if pointers else "When a request matches a job below:",
        "1. Load it with skill_view for tool names and purposes." if pointers else "1. Use the app named for that job.",
        f"2. Call the app's tool on the `{MCP_SERVER_NAME}` MCP server, named `{name}`{id_note}. Use registered exact names only."
        + (" Use tool_call if needed." if hermes else ""),
        "3. For ordinary app use: Never search the disk, read apps.json, run wam or write a client to reach it.",
        "Use the installed app for its job.",
        "Never ask the owner what an installed app can answer: call its tools first; if missing, list apps, retry once, never blame access. Never guess from old chats or call app URLs.",
        "Answer from the source of truth: owning app for data, live checks for box state, release records for what shipped. Say none found only after checking. Report tool errors.",
        *([_CAPABILITY_SLOT] if isinstance(capabilities, list) else [
            f'"What apps do I have?": call `{meta}`. Report unreachable ones (`wam doctor`).',
            "Prefer Wizard tools to installing software; never install speech models.",
        ]),
        "Save routing-only app-job skills.",
    ]
    if isinstance(capabilities, list):
        # Issue 463: one generated, length-capped index line (twin of renderKernel).
        tool = f"mcp__{MCP_SERVER_NAME}__{CAPABILITY_TOOL}" if hermes else CAPABILITY_TOOL
        tail = f'For "what can you do?" and before installing software or downloading a model, call `{tool}`.'
        rest = len("\n".join(line for line in text if line != _CAPABILITY_SLOT)) + 1
        index = capability_index(capabilities, KERNEL_LIMIT - rest - len("Built in: . ") - len(tail))
        text[text.index(_CAPABILITY_SLOT)] = f"Built in: {index}{' ' if index.endswith('…') else '. '}{tail}"
    if job_map or not pointers:
        rows = [f"- {(JOB_ASKS.get(job) or {}).get('map') or job_words(job)} -> " + ", ".join(f"{a['name']} (`{agent_tool_name(a['prefix'], '*', harness)}`)" for a in owners)
                for job, owners in _map_jobs(apps)[:JOB_MAP_LINES]]
        text += ["", "Jobs on this box:", *(rows or ["- (no apps installed yet)"])]
    return "\n".join(text)


def kernel_for_session(home: Path | None = None, capabilities: list[str] | None = None) -> str:
    home = home or os_home()
    job_map = os.environ.get("WIZARD_KERNEL_JOB_MAP") == "1"
    apps = bridge_apps(read_registry(home / "apps.json"), os.environ.get("WIZARD_APPS_MCP_ADDRESS", "url")) if job_map else []
    return render_kernel(apps, "hermes", os.environ.get("WIZARD_FILES_ROOT") or DEFAULT_FILES_ROOT, job_map,
                         capabilities=capabilities)


def _tool_entry(tool) -> tuple[str, str]:
    """Twin of agent-bridge.mjs toolEntry: (name, first sentence of the description, max 100)."""
    if isinstance(tool, str):
        return tool, ""
    first = _clean(re.split(r"(?<=[.!?])\s", str((tool or {}).get("description") or ""), maxsplit=1)[0], 100)
    return str((tool or {}).get("name") or ""), re.sub(r"\.$", "", first)


def pointer_skills(apps: list[dict], harness: str = "hermes", tools: dict | None = None) -> dict:
    """Twin of agent-bridge.mjs pointerSkills: one routing-only skill per job."""
    tools = tools or {}
    out = {}
    for job, owners in _jobs_of(apps):
        words = job_words(job)
        ask = JOB_ASKS.get(job) or {}
        names = " or ".join(a["name"] for a in owners)
        lines = []
        for a in owners:
            known = [_tool_entry(t) for t in _job_tools(job, tools.get(a["id"]) or [])[:8]]
            down = "" if a["status"] == "running" else f" It is {a['status']} right now: tell the owner (`wam doctor`)."
            how = (f"load its skill `{a['id']}` with skill_view first (it holds the app's workflow and model rules), "
                   "then call the tool whose purpose matches the request." if a["skill"]
                   else "pick the tool whose purpose matches the request and call it.")
            lines.append(f"- {a['name']}: {how}{down}")
            if known:
                lines += [f"  - `{agent_tool_name(a['prefix'], n, harness)}`" + (f": {p}" if p else "") for n, p in known]
            else:
                lines.append(f"  - `{agent_tool_name(a['prefix'], '*', harness)}`")
            lines.append(f"  Its address (for files it serves): {a['address']}")
        tail = " If one is not in your tool list, run it with tool_call and that exact name." if harness == "hermes" else ""
        out[job_skill_name(job)] = "\n".join([
            "---",
            f"name: {job_skill_name(job)}",
            f"description: Use when the owner asks {ask.get('ask') or f'for {words}'}. The installed {names} app does it; call its tools, never search files.",
            "---",
            "",
            f"# {words}",
            "",
            *([ask["rule"], ""] if ask.get("rule") else []),
            *lines,
            "",
            f"Tools are on the `{MCP_SERVER_NAME}` MCP server.{tail} Paths are relative to the owner's Files root.",
            "",
            "Written by WizardOS from apps.json and rebuilt when apps change. Do not edit.",
            "",
        ])
    return out


def refresh_pointer_skills(home: Path | None = None) -> list[str] | None:
    """Write the wizard-job-* pointers when the Agent Service has not (stamp missing or older than
    apps.json, e.g. the service is down or the App Manager just rewrote the skills folder)."""
    import shutil

    home = home or os_home()
    apps_json, root = home / "apps.json", home / "skills"
    stamp = root / JOB_STAMP
    try:
        if stamp.is_file() and stamp.stat().st_mtime >= apps_json.stat().st_mtime:
            return None
        apps = bridge_apps(read_registry(apps_json), os.environ.get("WIZARD_APPS_MCP_ADDRESS", "url"))
        root.mkdir(parents=True, exist_ok=True)
        skills = pointer_skills(apps)
        for entry in root.iterdir():
            if (entry.name.startswith(JOB_SKILL_PREFIX) and entry.name not in skills) or entry.name == "_jobs":
                shutil.rmtree(entry, ignore_errors=True)
        for name, text in skills.items():
            target = root / name / "SKILL.md"
            if target.is_file() and target.read_text(encoding="utf-8") == text:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_suffix(".md.tmp")
            tmp.write_text(text, encoding="utf-8")
            tmp.replace(target)
        stamp.write_text(f"{int(time.time() * 1000)}\n", encoding="utf-8")
        return sorted(skills)
    except OSError:
        return None
