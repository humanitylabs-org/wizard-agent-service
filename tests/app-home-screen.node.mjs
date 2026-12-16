// Home-screen pin capabilities (wizard.md home_screen) survive the Agent Service app projection, re-validated.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readApps } from '../server/wizard-os-settings.mjs'

function read(apps) {
  const root = mkdtempSync(join(tmpdir(), 'home-screen-'))
  try {
    const appsJsonPath = join(root, 'apps.json')
    writeFileSync(appsJsonPath, JSON.stringify({ apps }))
    return readApps({ appsJsonPath, launcherPath: join(root, 'missing.json') }).apps
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('installed home-screen capabilities survive the projection, validated', () => {
  const apps = read([
    { id: 'reader', name: 'Reader', view: { url: '/reader/' }, home_screen: { offline: true, position_keys: ['reader:*:pos:*'], route_state: 'reader' } },
    { id: 'legacy', name: 'Legacy', view: { url: '/legacy/' } },
    { id: 'off', name: 'Off', view: { url: '/off/' }, home_screen: { offline: false, position_keys: [] } },
    { id: 'loose', name: 'Loose', view: { url: '/loose/' }, home_screen: { offline: 'true', position_keys: ['*', 'ab*', 'abc\n', 5, 'ok-key:*'], route_state: '1bad' } },
    { id: 'string', name: 'String', view: { url: '/string/' }, home_screen: 'offline' },
    { id: 'array', name: 'Array', view: { url: '/array/' }, home_screen: [true] },
    { id: 'many', name: 'Many', view: { url: '/many/' }, home_screen: { position_keys: Array.from({ length: 12 }, (_, i) => `key${i}:*`) } },
  ])
  const by = id => apps.find(a => a.id === id)
  assert.deepEqual(by('reader').home_screen, { offline: true, position_keys: ['reader:*:pos:*'], route_state: 'reader' })
  for (const id of ['legacy', 'off', 'string', 'array']) assert.equal(Object.hasOwn(by(id), 'home_screen'), false, id)
  assert.deepEqual(by('loose').home_screen, { position_keys: ['ok-key:*'] })
  assert.equal(by('many').home_screen.position_keys.length, 8)
})

test('an app\'s declared earlier ids (renamed_from) reach the shell, validated', () => {
  const apps = read([
    { id: 'wizard-search', name: 'Search', view: { url: '/wizard-search/' }, renamed_from: ['search-preview', 'wizard-search', 'Bad Id', 5, 'search-preview'] },
    { id: 'plain', name: 'Plain', view: { url: '/plain/' } },
    { id: 'odd', name: 'Odd', view: { url: '/odd/' }, renamed_from: 'search-preview' },
  ])
  const by = id => apps.find(a => a.id === id)
  assert.deepEqual(by('wizard-search').renamed_from, ['search-preview'])
  for (const id of ['plain', 'odd']) assert.equal(Object.hasOwn(by(id), 'renamed_from'), false, id)
})

test('an app\'s short name (wizard.md short_name) reaches the shell, validated (wizard-ux issue 2363)', () => {
  const apps = read([
    { id: 'wizardos-tracker', name: 'WizardOS Tracker', view: { url: '/wizardos-tracker/' }, short_name: '  Tracker ' },
    { id: 'plain', name: 'Plain', view: { url: '/plain/' } },
    { id: 'long', name: 'Long', view: { url: '/long/' }, short_name: 'A name far too long for any tab' },
    { id: 'blank', name: 'Blank', view: { url: '/blank/' }, short_name: '   ' },
    { id: 'list', name: 'List', view: { url: '/list/' }, short_name: ['Tracker'] },
    { id: 'lines', name: 'Lines', view: { url: '/lines/' }, short_name: 'Two\nlines' },
  ])
  const by = id => apps.find(a => a.id === id)
  assert.equal(by('wizardos-tracker').short_name, 'Tracker')
  assert.equal(by('wizardos-tracker').name, 'WizardOS Tracker')
  for (const id of ['plain', 'long', 'blank', 'list', 'lines']) assert.equal(Object.hasOwn(by(id), 'short_name'), false, id)
})

test('the links an app opens (wizard.md opens_links) reach the shell, validated (wizard-ux issue 3037)', () => {
  const ok = { match: 'https://x.com/*/status/*', open: '/?post={url}' }
  const apps = read([
    { id: 'wizard-social', name: 'Wizard Social', view: { url: '/wizard-social/' }, opens_links: [ok,
      { match: 'https://*.x.com/*', open: '/' }, { match: 'ftp://x.com/*', open: '/' }, { match: 'https://x.com/*', open: '//evil.example/' },
      { match: 'https://x.com/*', open: '/../other/' }, { match: 'https://x.com/*', open: 'https://evil.example/' }, { match: 'https://x.com/*' }, 'https://x.com/', 5] },
    { id: 'plain', name: 'Plain', view: { url: '/plain/' } },
    { id: 'odd', name: 'Odd', view: { url: '/odd/' }, opens_links: ok },
    { id: 'headless', name: 'Headless', opens_links: [ok] },
    { id: 'many', name: 'Many', view: { url: '/many/' }, opens_links: Array.from({ length: 20 }, (_, i) => ({ match: `https://x.com/${i}/*`, open: '/' })) },
  ])
  const by = id => apps.find(a => a.id === id)
  assert.deepEqual(by('wizard-social').opens_links, [ok])
  for (const id of ['plain', 'odd', 'headless']) assert.equal(Object.hasOwn(by(id) || {}, 'opens_links'), false, id)
  assert.equal(by('many').opens_links.length, 16)
})
