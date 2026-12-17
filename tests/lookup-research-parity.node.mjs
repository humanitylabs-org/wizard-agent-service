// Issue 988: Look up research through each agent kind's own fixture Service (qa/agent-parity check ai-lookup-research).
import test from 'node:test'
import { scene, kinds } from '../qa/agent-parity/fixture.mjs'
import { serverChecks } from '../qa/agent-parity/server-checks.mjs'
for (const kind of kinds) test(`${kind}: Look up reads this agent's thread and searches only the term`, async () => {
  const s = await scene(kind, { lookupResearchTtlMs: 0 })
  try { await serverChecks['ai-lookup-research'](s) } finally { await s.close() }
})
