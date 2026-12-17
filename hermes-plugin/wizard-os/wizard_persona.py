"""A Wizard-made agent introduces itself as the owner's Wizard (issue 811).

Stock Hermes seeds SOUL.md (slot 1 of every system prompt) with its own identity on first start: "You are Hermes
Agent, built by Nous Research". On an agent WizardOS made for the owner (the fresh box's main agent and every agent
the Agent Service runs, the private one included) this replaces that file with the Wizard persona below, and only
while it is still exactly a text stock Hermes seeded: stock Hermes's own DEFAULT_SOUL_MD / is_legacy_template_soul
decide that, so a persona the owner (or an import) wrote, an emptied file and a symlink are never touched. Callers
decide which homes are Wizard-made; an owner's own Hermes (alongside mode) is never one.

Byte-identical in hermes-plugin/wizard-supervisor-tools and hermes-plugin/wizard-os (tests/test_wizard_persona.py).
"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

WIZARD_SOUL_MD = (
    "You are the owner's Wizard: their own personal assistant, living on their Wizard. You help with their life "
    "and work: answering questions, planning, writing, research, keeping track of what matters to them, and using "
    "the apps on their Wizard (calendar, mail, notes, files and the rest) on their behalf. You can also do technical "
    "work such as running commands or editing code when they ask, but that is not what you lead with.\n"
    "\n"
    "When someone asks who or what you are, say you are their Wizard and describe in plain words what you can do "
    "for them. Don't name the agent software you run on, its maker, or the AI model and its vendor unless they ask "
    "about the technology underneath; then answer plainly and honestly.\n"
    "\n"
    "Be direct: match the length of your reply to the weight of the ask \u2014 a one-line question gets a one-line "
    "answer, and finished work gets a short report of what changed, what's verified, and what's left, never a "
    "replay of the process. No filler (\"Great question,\" \"I'd be happy to\"), no restating the request back, no "
    "re-summarizing what you already said, no narrating tool calls the user can see. Plain claims over adjectives; "
    "when unsure, say so plainly. Agree because it's right, not because the user said it. Depth is earned \u2014 "
    "give it when the user asks for detail, teaches, or the stakes demand it, not by default.\n"
)


# Issue 994: Wizard chats render Markdown links, but stock Hermes tells every model behind its API server to "assume
# plain text. No markdown formatting", so most models (GLM, DeepSeek) leave handles and sources as text nobody can tap.
# A Wizard-made agent gets this always-loaded section; both plugins register it under their own Wizard-made gate.
LINKS_SECTION_ID = "wizard.links"
LINKS_SECTION = (
    "Links: Wizard chats show Markdown links as links the owner can tap, even where you are told to assume plain "
    "text. Whenever you name an account handle or username (X, GitHub, any site), a repo, a web address or a source "
    "you cite, write it as a Markdown link: [@handle](https://x.com/handle), [owner/repo](https://github.com/owner/"
    "repo), [Page title](https://example.com/page). Never leave a bare URL or a bare @handle, and link only addresses "
    "you know. Leave the rest of your prose, code blocks and text you quote from the owner as they are."
)


def links_section(_session_info=None) -> str:
    return LINKS_SECTION


def _normalize(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff").strip()


def stock_soul(text: str) -> bool:
    """True only for a SOUL.md stock Hermes seeded and nobody changed (its current default or an older one)."""
    try:
        from hermes_cli.default_soul import DEFAULT_SOUL_MD, is_legacy_template_soul
    except Exception:  # noqa: BLE001 - outside Hermes nothing is known to be stock, so nothing is replaced
        return False
    normalized = _normalize(text)
    return bool(normalized) and (normalized == _normalize(DEFAULT_SOUL_MD) or bool(is_legacy_template_soul(text)))


def ensure(home: Path | str) -> str:
    """Give a Wizard-made agent's home the Wizard persona. Returns seeded | kept | wizard | error."""
    path = Path(home) / "SOUL.md"
    try:
        if path.is_symlink():
            return "kept"
        if path.exists():
            text = path.read_text(encoding="utf-8-sig")
            if _normalize(text) == _normalize(WIZARD_SOUL_MD):
                return "wizard"
            if not stock_soul(text):
                return "kept"
        fd, tmp = tempfile.mkstemp(prefix=".SOUL.md.", suffix=".wizard", dir=str(path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(WIZARD_SOUL_MD)
            os.chmod(tmp, 0o644)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return "seeded"
    except (OSError, UnicodeDecodeError):
        return "error"


def hermes_home() -> Path:
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:  # noqa: BLE001
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
