#!/usr/bin/env node
// Issue 803: undo what one-filing lessons did, only with the owner's go. Dry run by default; --apply writes.
//
//   node server/channel-tag-cleanup.mjs [path/to/channels.sqlite] [--apply]
//
// (inside the Service container: the same command; the store defaults to $WIZARD_OS_HOME or ~/.wizard-os.)
//
// What it removes:
// - extra tags the Service or the agent added next to a chat's main tag (James, 2 Dec: automatic tagging adds at most
//   one tag per chat; extra tags come only from the owner). Owner-added tags, and every chat's main tag, stay.
// - learned channel subjects the issue 803 rule would not have learned: one another of the agent's channels is named
//   after ("wizardos" on Reports), or fewer than SUBJECT_LEARN_MIN owner filings that are most of that subject's.
// - learned covers that are such a subject (a "WizardOS" cover learned by Reports).
// --apply first writes a backup next to the store (channels.sqlite.bak-tag-cleanup-<time>) and then removes all of it
// in one transaction. It never records the removals as the owner's (tag_removed), so nothing else changes.
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { subjectFitsChannel } from './thread-spaces.mjs'
import { SUBJECT_LEARN_MIN } from './channel-store.mjs'
import { wizardOsHome } from './wizard-os-settings.mjs'

const tableExists = (db, name) => Boolean(db.prepare("SELECT 1 AS y FROM sqlite_master WHERE type='table' AND name=?").get(name))
const plain = text => (String(text || '').toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || []).join(' ')

/** What the cleanup would remove (or removed, with apply). -> {extraTags, subjects, covers, backup} */
export function cleanupChannelTags(path, { apply = false, now = Date.now } = {}) {
  if (!existsSync(path)) throw new Error(`no channel store at ${path}`)
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=5000')
    const channels = db.prepare('SELECT id, agent, name, kind FROM channels').all()
    const byId = new Map(channels.map(c => [c.id, c]))
    const namedElsewhere = (subject, channelId) => {
      const own = byId.get(channelId)
      return channels.some(c => c.id !== channelId && (!own || c.agent === own.agent) && c.kind !== 'alerts' && subjectFitsChannel(subject, c))
    }
    const extraTags = tableExists(db, 'tags') ? db.prepare(`SELECT t.agent, t.session_id, t.channel_id FROM tags t
      LEFT JOIN membership m ON m.agent=t.agent AND m.session_id=t.session_id
      WHERE t.tagged_by='agent' AND m.channel_id IS NOT NULL AND m.channel_id<>t.channel_id`).all() : []
    const filings = tableExists(db, 'subject_filings')
    const here = filings ? db.prepare('SELECT COUNT(*) AS n FROM subject_filings WHERE channel_id=? AND agent=? AND subject=?') : null
    const all = filings ? db.prepare('SELECT COUNT(DISTINCT session_id) AS n FROM subject_filings WHERE agent=? AND subject=?') : null
    const subjects = db.prepare('SELECT channel_id, subject FROM channel_subjects').all().map(r => {
      const agent = byId.get(r.channel_id)?.agent || 'hermes'
      const n = here ? here.get(r.channel_id, agent, r.subject).n : 0, total = all ? all.get(agent, r.subject).n : 0
      const why = namedElsewhere(r.subject, r.channel_id) ? 'another channel is named after it'
        : n < SUBJECT_LEARN_MIN || n * 2 <= total ? `${n} owner filing${n === 1 ? '' : 's'} (needs ${SUBJECT_LEARN_MIN}, most of ${total})` : ''
      return { ...r, why }
    }).filter(r => r.why)
    const covers = tableExists(db, 'channel_covers') ? db.prepare("SELECT channel_id, phrase FROM channel_covers WHERE source='learned' AND negative=0").all()
      .filter(r => plain(r.phrase) && namedElsewhere(r.phrase, r.channel_id)) : []
    let backup = ''
    if (apply && (extraTags.length || subjects.length || covers.length)) {
      backup = `${path}.bak-tag-cleanup-${Math.floor(now() / 1000)}`
      db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`)
      const dropTag = db.prepare('DELETE FROM tags WHERE agent=? AND session_id=? AND channel_id=?')
      const dropSubject = db.prepare('DELETE FROM channel_subjects WHERE channel_id=? AND subject=?')
      const dropCover = db.prepare("DELETE FROM channel_covers WHERE channel_id=? AND phrase=? AND source='learned' AND negative=0")
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const t of extraTags) dropTag.run(t.agent, t.session_id, t.channel_id)
        for (const s of subjects) dropSubject.run(s.channel_id, s.subject)
        for (const c of covers) dropCover.run(c.channel_id, c.phrase)
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    }
    const name = id => byId.get(id)?.name || id
    return {
      applied: apply, backup,
      extraTags: { count: extraTags.length, byChannel: Object.fromEntries([...extraTags.reduce((m, t) => m.set(name(t.channel_id), (m.get(name(t.channel_id)) || 0) + 1), new Map())]) },
      subjects: subjects.map(s => ({ channel: name(s.channel_id), subject: s.subject, why: s.why })),
      covers: covers.map(c => ({ channel: name(c.channel_id), phrase: c.phrase })),
    }
  } finally { db.close() }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2)
  const path = resolve(args.find(a => !a.startsWith('--')) || resolve(wizardOsHome(), 'channels.sqlite'))
  try {
    const result = cleanupChannelTags(path, { apply: args.includes('--apply') })
    console.log(JSON.stringify(result, null, 2))
    if (!result.applied) console.log('Dry run: nothing changed. Run again with --apply (only with the owner\u2019s go).')
  } catch (error) { console.error(String(error?.message || error)); process.exit(1) }
}
