// The same title/subject rules as main, with service-owned state isolated per agent.
import { join } from 'node:path'
import { ThreadTitleStore, titleToApply, titleContextLine } from './thread-titles.mjs'

// `postNames(agentId)` (issue 766): the agent's channel names while channels are on (titles are post names), else null.
export function createRoutedPresentation({ registry, subjects, spaces, heavyStatus = (_agent, _id, status) => status, heavyNotices = () => '', trackerNote = () => '', postNames = (_agent) => null }) {
  const stores = new Map(), currentSubjects = new Map()
  const store = agent => {
    if (!stores.has(agent.id)) stores.set(agent.id, new ThreadTitleStore(join(registry.agentsDir, agent.id, 'wizard-thread-titles.json')))
    return stores.get(agent.id)
  }
  const pair = (agent, id) => JSON.stringify([agent.id, id])
  return {
    async project(agent, row, attention, assistantAt, headers) {
      const guarded = heavyStatus(agent.id, row.id, attention)
      if (guarded !== attention) { attention = guarded; row = { ...row, status: 'running', wizard_waiting_on: 'heavy' } }
      const titles = store(agent)
      spaces?.apply(agent.id, row.id, attention, row)
      const applied = subjects.apply(row.id, attention, agent.id)
      if (applied?.subject) { currentSubjects.set(pair(agent, row.id), applied.subject); if (currentSubjects.size > 2000) currentSubjects.delete(currentSubjects.keys().next().value) }
      const record = titles.get(row.id)
      // Hermes remains canonical; user titles and explicit owner renames are never overwritten.
      const unknownAuthority = !record && row.title && !['llm', 'auto', 'derived'].includes(row.title_source)
      let names = null
      try { names = postNames(agent.id) } catch { names = null }
      const post = Array.isArray(names)
      const proposal = unknownAuthority || row.title_source === 'user' && !record ? '' : titleToApply({ currentTitle: row.title, proposed: applied?.title, record, assistantAt, post, avoid: post ? names : [], subject: attention?.subject })
      if (proposal) {
        const patchHeaders = new Headers(headers); patchHeaders.set('Content-Type', 'application/json')
        const response = await registry.fetchAgent(agent, `/api/sessions/${encodeURIComponent(row.id)}`, { method: 'PATCH', headers: patchHeaders, body: JSON.stringify({ title: proposal }), redirect: 'manual', signal: AbortSignal.timeout(3000) })
        await response.body?.cancel()
        if (response.ok) {
          titles.recordRename(row.id, { from: row.title || '', to: proposal, by: 'agent', assistantAt, since: row.created_at || row.started_at || null })
          row = { ...row, title: proposal }
        }
      }
      return { ...row, ...(applied ? { wizard_attention: applied } : {}), wizard_title_history: titles.visibleHistory(row.id) }
    },
    noteRename(agent, id, title) {
      const titles = store(agent)
      titles.recordRename(id, { from: titles.get(id)?.title || '', to: title, by: 'you' })
    },
    fileStatus(agent, id, attention) { return spaces?.apply(agent.id, id, attention) },
    async runNote(agent, id, headers) {
      const spaceNote = [spaces?.runNote(agent.id, id), heavyNotices(agent.id, id), trackerNote(agent.id, id)].filter(Boolean).join('\n')
      // Read only this exact selected pair. No main/profile fallback or cross-agent search.
      const response = await registry.fetchAgent(agent, `/api/sessions/${encodeURIComponent(id)}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(1500) })
      if (!response.ok) { await response.body?.cancel(); return [subjects.runNote(), spaceNote].filter(Boolean).join('\n') }
      const payload = await response.json(), row = payload.session || payload
      return [titleContextLine(row.title, store(agent).get(id)), subjects.runNote(currentSubjects.get(pair(agent, id)) || ''), spaceNote].filter(Boolean).join('\n')
    },
  }
}
