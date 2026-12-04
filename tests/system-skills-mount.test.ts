// Issue 810: a container agent (the private Tinfoil agent included) lists the box's system skills, so the first
// chat's run note can load `wizard-guide`. The runtime helper mounts them (ops/agent-runtime/test_agent_runtime.py).
import { expect, it } from 'vitest'
import { hermesConfigYaml, PRESETS, SYSTEM_SKILLS_DIR } from '../server/agents.mjs'

const agent = (over: any = {}) => ({
  schema: 1, id: 'private', label: 'Private', harness: 'hermes', privacy: 'private',
  model: { provider: 'tinfoil', model: 'glm-5-3', allowed_models: ['glm-5-3'], fallback: false },
  permissions: { preset: 'private', ...PRESETS[0].permissions, read_standard_chats: false },
  runtime: { kind: 'container', app_id: 'agent-private', port: 18650 }, ...over,
})
const block = `skills:\n  external_dirs:\n    - "${SYSTEM_SKILLS_DIR}"\n`

it('the private agent lists the system skills read from the main agent\'s path', () => {
  expect(SYSTEM_SKILLS_DIR).toBe('/opt/wizard-builder/current/system-skills')
  const yaml = hermesConfigYaml(agent(), { gatewayUrl: 'http://wizard-agent-service:8787/wizard/mcp' })
  expect(yaml).toContain(block)
  expect(yaml.match(/^skills:/gmu)).toHaveLength(1)
})

it('a standard container agent lists them too; a restricted one (own runtime, no such mount) does not', () => {
  const standard = agent({ privacy: 'standard', model: { provider: 'anthropic', model: 'claude-sonnet-4-5', fallback: false } })
  expect(hermesConfigYaml(standard)).toContain(block)
  const restricted = agent({ privacy: 'standard', model: { provider: 'anthropic', model: 'claude-sonnet-4-5', fallback: false },
    runtime: { kind: 'container', app_id: 'agent-r', port: 18651, isolation: 'restricted' } })
  expect(hermesConfigYaml(restricted)).not.toContain('external_dirs')
})
