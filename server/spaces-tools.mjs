// Always-on gateway capability. Identity is supplied by the authenticated bridge, never tool arguments.
import { randomUUID } from 'node:crypto'
import { readUiPreferences, updateUiPreferences, fileInOneSpace } from './ui-preferences.mjs'
import { spaceAgent, normalizeSpaceId } from './thread-spaces.mjs'
import { channelAutoName, bareChannelName } from './channel-emoji.mjs'
const threadId = /^[A-Za-z0-9._:-]{1,180}(?![\s\S])/u
const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const sid = { type: 'string', description: 'Exact existing own Space ID.' }
const ids = { type: 'array', items: { type: 'string' }, maxItems: 500 }
const definitions = [
  ['spaces_list', 'List only your own Spaces (id, name, count).', schema()],
  ['spaces_create', 'Create an empty Space for yourself when the owner asks. Reuses an existing same-name Space.', schema({ name: { type: 'string', minLength: 1, maxLength: 60 } }, ['name'])],
  ...['add', 'remove'].map(op => [`spaces_${op}`, `${op === 'add' ? 'Add' : 'Remove'} your own canonical thread IDs ${op === 'add' ? 'into' : 'from'} your own Space. ${op === 'add' ? 'A thread is in one Space at a time: this removes it from your other Spaces. ' : ''}Idempotent.`, schema({ space_id: sid, thread_ids: ids }, ['space_id', 'thread_ids'])]),
  ['spaces_delete', 'Delete your own Space only when asked; never deletes threads.', schema({ space_id: sid }, ['space_id'])],
  ['spaces_search_threads', 'Search your own thread metadata (IDs, titles, subjects), including archived and background threads. `background: true` = the owner sent it to the inbox (Send to inbox): it is not in Chats but not gone; Open on its inbox item brings it back. Search with an empty query before ever saying a chat is gone. No message content or other agents. Page with offset; empty query lists candidates.', schema({ query: { type: 'string', maxLength: 200 }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } })],
].map(([name, description, inputSchema]) => ({ name, description: `[Wizard Spaces] ${description}`, inputSchema }))
const fail = message => { throw new Error(message) }
const summary = s => ({ id: s.id, name: s.name, count: s.threads.length })
// `channels` (issue 440, WIZARD_CHANNEL_STORE=1): the same tools read and write the channel store instead.
const channelSummary = c => ({ id: c.id, name: c.name, count: c.count })
export function createSpacesTools({ path, loadThreads, threadExists, agentExists = () => true, channels = null, sentToInbox = () => false }) {
  const own = (id, agent) => { if (!channels) return readUiPreferences(path).spaces.some(s => s.id === id && spaceAgent(s) === agent); try { return channels.get(id).agent === agent } catch { return false } }
  return {
    list: () => definitions,
    async call(name, args, agent) {
      const def = definitions.find(t => t.name === name)
      if (!def) return null
      try {
        if (!agent || !agentExists(agent)) fail('not_found')
        if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).some(k => !Object.hasOwn(def.inputSchema.properties, k)) || def.inputSchema.required.some(k => !Object.hasOwn(args, k))) fail('invalid_arguments')
        let result
        if (name === 'spaces_search_threads') {
          const { query = '', offset = 0, limit = 100 } = args
          if (typeof query !== 'string' || query.length > 200 || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) fail('invalid_arguments')
          const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
          const rows = await loadThreads(agent)
          const seen = new Set()
          const matches = rows.filter(row => {
            if (!row || typeof row.id !== 'string' || !threadId.test(row.id) || seen.has(row.id) || row.parent_session_id || row.source === 'tool') return false
            // A hidden thread lists only when the owner sent it to the inbox himself (issue 928); worker threads he never saw stay out.
            if (row.hidden && !sentToInbox(agent, row.id)) return false
            seen.add(row.id); return true
          }).map(row => ({ id: row.id, title: String(row.title || row.name || ''), subject: String(row.wizard_attention?.subject || row.subject || ''), archived: Boolean(row.archived), ...(row.hidden ? { background: true } : {}) }))
            .filter(row => words.every(word => `${row.id} ${row.title} ${row.subject}`.toLowerCase().includes(word)))
          result = { threads: matches.slice(offset, offset + limit), total: matches.length, offset, has_more: offset + limit < matches.length }
        } else if (name === 'spaces_list') {
          result = { spaces: channels ? channels.list({ agent }).channels.filter(c => !c.archived).map(channelSummary) : readUiPreferences(path).spaces.filter(s => spaceAgent(s) === agent).map(summary) }
        } else {
          if (name === 'spaces_create') {
            if (typeof args.name !== 'string' || !args.name.trim() || args.name.length > 60 || /[\u0000-\u001f\u007f]/u.test(args.name)) fail('invalid_arguments')
          } else {
            if (!normalizeSpaceId(args.space_id)) fail('not_found')
            // Refuse a foreign target before history lookup (same answer as missing).
            if (!own(args.space_id, agent)) fail('not_found')
            if (name !== 'spaces_delete') {
              if (!Array.isArray(args.thread_ids) || args.thread_ids.length > 500 || args.thread_ids.some(id => typeof id !== 'string' || !threadId.test(id))) fail('invalid_arguments')
              for (const id of new Set(args.thread_ids)) if (!await threadExists(agent, id)) fail('thread_not_found')
            }
          }
          if (channels) result = channelCall(channels, name, args, agent, own)
          else {
          // No await from this fresh read through atomic rename. Owner PUTs and status filing share this process.
          let spaces = readUiPreferences(path).spaces
          let space
          if (name === 'spaces_create') {
            space = spaces.find(s => spaceAgent(s) === agent && s.name.toLowerCase() === args.name.trim().toLowerCase())
            if (!space) {
              if (spaces.length >= 50) fail('spaces_limit')
              space = { id: `space-${randomUUID()}`, name: args.name.trim(), agent, threads: [], createdAt: new Date().toISOString() }
              spaces.push(space)
            }
          } else {
            space = spaces.find(s => s.id === args.space_id && spaceAgent(s) === agent)
            if (!space) fail('not_found') // may have been deleted while checking thread ownership
            if (name === 'spaces_delete') spaces = spaces.filter(s => s !== space)
            else if (name === 'spaces_add') {
              const threads = [...new Set([...space.threads, ...args.thread_ids])]
              if (threads.length > 500) fail('threads_limit')
              spaces = fileInOneSpace(spaces, space, args.thread_ids)
            } else space.threads = space.threads.filter(id => !args.thread_ids.includes(id))
          }
          const saved = updateUiPreferences(path, { spaces })
          result = name === 'spaces_delete' ? { deleted: space.id } : { space: summary(saved.spaces.find(s => s.id === space.id)) }
          }
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (error) {
        // Never echo arguments, runtime exceptions, titles or foreign metadata in errors.
        const allowed = new Set(['not_found', 'thread_not_found', 'invalid_arguments', 'spaces_limit', 'threads_limit'])
        if (error?.code === 'channels_limit') error.message = 'spaces_limit'
        if (error?.code === 'channel_not_found') error.message = 'not_found'
        return { isError: true, content: [{ type: 'text', text: allowed.has(error.message) ? error.message : 'spaces_unavailable' }] }
      }
    },
  }
}

// Synchronous from the ownership check through the write; the store's own transaction keeps each change atomic.
function channelCall(channels, name, args, agent, own) {
  if (name === 'spaces_create') {
    // wizard-ux issue 1580 (on for everyone): a fitting emoji goes in front ("Money" -> "💰 Money"); a channel already
    // named as asked (with or without that emoji) is reused, never made twice. Words compare without a leading emoji, so
    // "💰 Money" also finds an owner's plain "Money"; an exact name wins.
    const typed = args.name.trim(), low = n => n.toLowerCase(), all = channels.list({ agent }).channels
    const same = all.find(c => low(c.name) === low(typed)) || all.find(c => low(bareChannelName(c.name)) === low(bareChannelName(typed)))
    return { space: channelSummary(same ? channels.get(same.id) : channels.create({ name: channelAutoName(typed), agent, reuseName: true })) }
  }
  if (!own(args.space_id, agent)) fail('not_found') // may have been deleted while checking thread ownership
  if (name === 'spaces_delete') return channels.remove(args.space_id)
  for (const id of new Set(args.thread_ids)) {
    if (name === 'spaces_add') channels.move({ sessionId: id, channelId: args.space_id, agent, filedBy: 'agent' })
    else if (channels.channelOf(agent, id) === args.space_id) channels.move({ sessionId: id, channelId: null, agent })
  }
  return { space: channelSummary(channels.get(args.space_id)) }
}
