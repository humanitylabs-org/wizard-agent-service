---
wizard: 0.2
id: wizard-agent-service
name: Wizard Agent Service
type: service
category: system
version: 0.3.0-candidate.20261012
summary: "The Wizard API: chats, runs, approvals, voice and the one app gateway. Shells install separately."
icon: icon.png
license: MIT
source: https://github.com/humanitylabs-org/wizard-agent-service
runtime:
  kind: runtipi
  config: runtipi/config.json
  compose: runtipi/docker-compose.yml
system: true
provides:
- agent-service
uses:
- hermes-agent
- transcriber
- files
skill: skill/SKILL.md
health: /wizard/health
mcp:
  path: /wizard/mcp
  port: 8787
# Direct calls to model providers (wizard-os spec/WIZARD_MD.md rule 18, DECISIONS #118). The service sends a chat only
# to the model of the agent the owner chose and signed in to (main agent, private agent, restricted agent egress);
# its usage and account reads send only the owner's own sign-in. The agent inbox's private model (agent-alerts.mjs)
# runs only with the owner's wizard/agent-inbox switch on.
cloud_hosts:
  api.anthropic.com:
    sends: your chats and their context, only to the Claude account you signed in for an agent
    owner_route: true
  api.openai.com:
    sends: your chats and their context, only to the ChatGPT account you signed in for an agent
    owner_route: true
  inference.tinfoil.sh:
    sends: your private agent's chats, and inbox events once you turn the agent inbox on
    owner_route: true
  openrouter.ai:
    sends: a restricted agent's chats, only when you choose OpenRouter as its provider
    owner_route: true
---

# Wizard Agent Service

The headless half of the Wizard shell ([wizard-os DECISIONS #36](https://github.com/humanitylabs-org/wizard-os/blob/main/docs/DECISIONS.md)):
it fills the `agent-service` spot and serves the `/wizard/...` API that every shell talks to.
The Wizard shell itself ([wizard-ux](https://github.com/humanitylabs-org/wizard-ux)) is a separate view app
in the `shell` spot; either can be updated or replaced without touching the other.

- Sits in front of the agent's API (`hermes-agent`, or the box's own Hermes in alongside mode).
- Owns threads, runs, approvals, files and voice; its state lives in its own app-data folder, so a shell
  update never touches it.
- Serves the one `wizard` MCP gateway (`/wizard/mcp`) that carries every installed app's tools.
- Voice goes to the `transcriber` app. No cloud speech service.

Reach it through the shell. Its port is published on the box's loopback only.
