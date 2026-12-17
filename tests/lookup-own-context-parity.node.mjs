// Issue 996: Look up's own context through each agent kind's own fixture Service (qa/agent-parity check ai-lookup-own-context).
import test from 'node:test'
import { scene, kinds } from '../qa/agent-parity/fixture.mjs'
import { serverChecks } from '../qa/agent-parity/server-checks.mjs'
for (const kind of kinds) test(`${kind}: Look up reads this agent's own notes and earlier threads`, async () => {
  const s = await scene(kind, { lookupOwnContext: () => true })
  try { await serverChecks['ai-lookup-own-context'](s) } finally { await s.close() }
})
