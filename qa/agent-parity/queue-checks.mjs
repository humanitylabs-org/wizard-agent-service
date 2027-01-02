import assert from 'node:assert/strict'
import { post } from './fixture.mjs'
async function exercise(s, restart=false, model=false) {
  const first = await s.request('/v1/runs', post({session_id:'wizard_parity',input:'First held synthetic turn',model:'fixture-model',provider:'anthropic'}))
  assert.equal(first.status,202); const a = await first.json()
  const secondInit=post({session_id:'wizard_parity',input:'Second queued synthetic turn',model:'fixture-other',provider:'anthropic'})
  const second=await s.request('/v1/runs',secondInit);assert.equal(second.status,202);const b=await second.json()
  assert.equal(b.status,'queued'); assert.notEqual(a.run_id,b.run_id)
  assert.equal(s.runs.size,1,'second turn must not be sent to a busy runtime')
  if(model) {
    const change=await s.request('/api/sessions/wizard_parity/model',post({model:'fixture-model',provider:'anthropic'}));assert.equal(change.status,200)
    const steer=await s.request(`/v1/runs/${b.run_id}/steer`,post({input:'Synthetic queued guidance'}));assert.ok([200,202].includes(steer.status))
  }
  if(restart) {
    Object.assign([...s.runs.values()][0],{status:'completed',output:'First synthetic completed',updated_at:Date.now()/1000})
    await s.restart()
    for(let i=0;i<30&&s.runs.size!==2;i++)await new Promise(r=>setTimeout(r,20))
    assert.equal(s.runs.size,2,'restart must resume a queued turn without opening Chats or polling that agent')
  }
  assert.equal((await s.request(`/v1/runs/${b.run_id}`)).status,200)
  const replay=await s.request('/v1/runs',secondInit);assert.equal(replay.status,202);assert.equal((await replay.json()).run_id,b.run_id)
  assert.equal(s.runs.size,restart?2:1)
  const upstreamFirst=[...s.runs.values()][0];upstreamFirst.status='completed';upstreamFirst.output='First synthetic completed';upstreamFirst.updated_at=Date.now()/1000
  let current
  for(let i=0;i<30;i++) { current=await (await s.request(`/v1/runs/${b.run_id}`)).json();if(s.runs.size===2)break;await new Promise(r=>setTimeout(r,20)) }
  assert.equal(s.runs.size,2,'completion must dispatch queued turn once')
  const sent=s.seen.filter(r=>r.method==='POST'&&r.path.endsWith('/v1/runs')).at(-1).body
  assert.equal(sent.model,'fixture-other');if(s.kind==='main')assert.equal(sent.provider,'anthropic');else assert.equal(sent.provider,undefined,'routed runtime keeps its configured provider, never the registry account id')
  assert.ok(JSON.stringify(sent.input).includes('Second queued synthetic turn'))
  if(model)assert.ok(JSON.stringify(sent.input).includes('Synthetic queued guidance'))
  await s.restart()
  const after=await s.request(`/v1/runs/${b.run_id}`);assert.equal(after.status,200);assert.equal(s.runs.size,2,'a second restart must not duplicate dispatch')
  assert.equal((await after.json()).agent_id,s.id)
}
async function lockedSelectorBoundary(s) {
 try {
  const selector = model => s.request('/api/sessions/wizard_parity/model', post({ model, provider: 'anthropic' }))
  const sonnet = 'claude-sonnet-5-5', opus = 'claude-opus-5-5'
  assert.equal((await selector(opus)).status, 200)
  const first = await s.request('/v1/runs', post({ session_id: 'wizard_parity', input: 'Synthetic held turn', model: sonnet, provider: 'anthropic', require_model_lock: true }))
  assert.equal(first.status, 202)
  const queuedInit = post({ session_id: 'wizard_parity', input: 'Synthetic immutable Opus admission', model: opus, provider: 'anthropic', require_model_lock: true })
  const queued = await s.request('/v1/runs', queuedInit)
  assert.equal(queued.status, 202)
  const receipt = await queued.json()
  assert.equal(receipt.status, 'queued')
  assert.equal(s.runs.size, 1)
  const change = await selector(sonnet)
  assert.equal(change.status, 200, `${s.kind}: switch between this agent's declared allowed models`)
  Object.assign([...s.runs.values()][0], { status: 'completed', output: 'Synthetic first result' })
  const until = Date.now() + 5_000
  while (s.runs.size < 2 && Date.now() < until) {
    await s.request(`/v1/runs/${receipt.run_id}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(s.runs.size, 2, `${s.kind}: queued work must dispatch`)
  const sends = () => s.seen.filter(row => row.method === 'POST' && /\/(?:v1\/runs|chat\/stream)$/.test(row.path))
  assert.equal(sends().at(-1).body.model, opus, `${s.kind}: a later selector cannot rewrite an admitted exact lock`)
  assert.equal(sends().at(-1).body.require_model_lock, true)
  Object.assign([...s.runs.values()][1], { status: 'completed', output: 'Synthetic locked result' })
  await s.request(`/v1/runs/${receipt.run_id}`)
  await s.restart()
  const replay = await s.request('/v1/runs', queuedInit)
  assert.equal(replay.status, 202)
  assert.equal((await replay.json()).run_id, receipt.run_id)
  assert.equal(s.runs.size, 2, `${s.kind}: restart/replay cannot duplicate the admitted send`)
  assert.equal((await selector(sonnet)).status, 200, `${s.kind}: an idle selector change remains available`)
  assert.equal(s.runs.size, 2, `${s.kind}: picker changes are not additional chat admissions`)
 } finally {
   // Also drain native fixture streams when an assertion fails.
   for (const run of s.runs.values()) Object.assign(run, { status: 'completed', output: 'Synthetic cleanup' })
 }
}
// A steer the run accepted but never consumed (Hermes ends the run with it in `pending_steer`)
// becomes exactly one ordinary turn in the same thread on the same model, and survives a restart.
async function pendingSteer(s) {
  const first = await s.request('/v1/runs', post({session_id:'wizard_parity',input:'Synthetic steered turn',model:'fixture-other',provider:'anthropic'}))
  assert.equal(first.status,202); const a = await first.json()
  assert.equal(s.runs.size,1)
  const steer = 'Synthetic late steer the run never read'
  Object.assign([...s.runs.values()][0],{status:'completed',output:'Synthetic answer',pending_steer:steer,updated_at:Date.now()/1000})
  for(let i=0;i<30&&s.runs.size!==2;i++) { await s.request(`/v1/runs/${a.run_id}`); await new Promise(r=>setTimeout(r,20)) }
  assert.equal(s.runs.size,2,'an unconsumed steer must be admitted as the next turn')
  const sent=s.seen.filter(r=>r.method==='POST'&&r.path.endsWith('/v1/runs')).at(-1)
  assert.equal(sent.body.session_id,'wizard_parity'); assert.equal(sent.body.model,'fixture-other')
  assert.ok(JSON.stringify(sent.body.input).includes(steer))
  assert.match(String(sent.headers['idempotency-key']),/^wizard-pending-steer-/)
  const replay=[...s.runs.values()][1]; Object.assign(replay,{status:'completed',output:'Synthetic steer answered',updated_at:Date.now()/1000})
  await s.restart()
  for(let i=0;i<10;i++) { await s.request(`/v1/runs/${a.run_id}`); await new Promise(r=>setTimeout(r,20)) }
  assert.equal(s.runs.size,2,'a restart must never replay the steer twice')
}
// Hermes can take minutes to accept one new run. While it does, that message stays saved and is sent once,
// another thread's message is still sent, and health still answers at once.
async function slowAdmission(s) {
  const release = s.holdAdmissions('wizard_parity_slow')
  const safety = setTimeout(release, 5000) // a regression fails below instead of hanging the matrix
  let a
  try {
    const started = performance.now()
    const slow = await s.request('/v1/runs', post({session_id:'wizard_parity_slow',input:'Synthetic turn Hermes is slow to accept',model:'fixture-model',provider:'anthropic'}))
    assert.equal(slow.status,202); a = await slow.json()
    assert.ok(performance.now()-started < 2500, `${s.kind}: admission must not wait for Hermes to accept the run`)
    const other = await s.request('/v1/runs', post({session_id:'wizard_parity',input:'Synthetic turn in another thread',model:'fixture-model',provider:'anthropic'}))
    assert.equal(other.status,202); const b = await other.json()
    for (let i=0;i<50&&![...s.runs.values()].some(r=>r.session_id==='wizard_parity');i++) { await s.request(`/v1/runs/${b.run_id}`); await new Promise(r=>setTimeout(r,20)) }
    assert.ok([...s.runs.values()].some(r=>r.session_id==='wizard_parity'), `${s.kind}: another thread's message must send while one admission waits`)
    const healthStarted = performance.now()
    const health = await fetch(`${s.origin()}/wizard/health`)
    assert.equal(health.status,200)
    assert.ok(performance.now()-healthStarted < 1500, `${s.kind}: health must answer while an admission waits`)
    if (s.kind==='main') assert.equal((await health.json()).queue.launching,1)
    assert.equal((await s.request(`/v1/runs/${a.run_id}`)).status,200)
  } finally { clearTimeout(safety); release() }
  for (let i=0;i<100&&![...s.runs.values()].some(r=>r.session_id==='wizard_parity_slow');i++) { await s.request(`/v1/runs/${a.run_id}`); await new Promise(r=>setTimeout(r,20)) }
  assert.ok([...s.runs.values()].some(r=>r.session_id==='wizard_parity_slow'), `${s.kind}: the slow message is sent once Hermes answers`)
  const sends = s.seen.filter(r=>r.method==='POST'&&r.path.endsWith('/v1/runs')&&r.body?.session_id==='wizard_parity_slow')
  assert.equal(sends.length,1,`${s.kind}: the slow message must reach Hermes exactly once`)
  for (const run of s.runs.values()) Object.assign(run,{status:'completed',output:'Synthetic cleanup'})
}
// Issue 804: owner messages that wait behind a running turn in one thread reach the agent as ONE follow-up turn, in
// order, each with its own words and taps line; the thread still shows each message as its own bubble, and every one
// of their run ids reads the one reply. A single waiting message and a steer into the running turn are unchanged.
async function foldWaitingOwnerTurns(s) {
  const sid = 'wizard_parity_fold'
  const sends = () => s.seen.filter(r => r.method === 'POST' && r.path.endsWith('/v1/runs') && r.body?.session_id === sid)
  const finishAll = () => { for (const run of s.runs.values()) if (run.session_id === sid && run.status === 'running') Object.assign(run, { status: 'completed', output: 'Synthetic reply', updated_at: Date.now() / 1000 }) }
  const settle = async (ids, count) => { for (let i = 0; i < 60 && sends().length < count; i++) { for (const id of ids) await s.request(`/v1/runs/${id}`); await new Promise(r => setTimeout(r, 20)) } }
  try {
    assert.equal((await s.request('/api/sessions', post({ id: sid, source: 'wizard-mobile' }))).status, 201)
    const first = await (await s.request('/v1/runs', post({ session_id: sid, input: 'Synthetic long first task', model: 'fixture-model', provider: 'anthropic' }))).json()
    assert.equal(sends().length, 1)
    // A steer into the running turn still goes to that turn, as today.
    const steer = await s.request(`/v1/runs/${first.run_id}/steer`, post({ input: 'Synthetic steer while working' }))
    assert.ok([200, 202].includes(steer.status), `${s.kind}: steer into the running turn`)
    // wizard-ux#3461: once Hermes has stored the steer (in its wrapper), the thread shows those words once, not also as the Service's copy.
    const steerRows = async () => (await (await s.request(`/api/sessions/${sid}/messages?view=wizard`)).json()).data.filter(m => m.role === 'user' && String(m.content).includes('Synthetic steer while working'))
    const waiting = await steerRows()
    assert.ok(waiting.length <= 1 && waiting.every(m => m.wizard_queue?.status === 'steered'), `${s.kind}: a steer not yet read shows at most once`)
    if (s.kind === 'main') assert.equal(waiting.length, 1, 'main: another device sees the steer before the agent reads it')
    s.sessions.get(sid).messages.push({ role: 'user', display_kind: 'steer', timestamp: Date.now() / 1000, content: '[OUT-OF-BAND USER MESSAGE — a direct message from the user]\nSynthetic steer while working\n[/OUT-OF-BAND USER MESSAGE]' })
    const read = await steerRows()
    assert.ok(read.length === 1 && read[0].display_kind === 'steer' && !read[0].wizard_queue, `${s.kind}: a steer Hermes has taken in shows once, as Hermes' own row`)
    const words = ['Tapped Turn it on · Synthetic switch\n[WIZARD_TAPS_V1]{"taps":[{"group":"Synthetic switch","button":"on","label":"Turn it on"}]}',
      'Tapped Drop it · Synthetic sound\n[WIZARD_TAPS_V1]{"taps":[{"group":"Synthetic sound","button":"drop","label":"Drop it"}]}',
      'Synthetic typed afterthought']
    const ids = []
    // Issue 1012: sends admitted in the same millisecond (a frozen clock) still keep the order they were sent in.
    const realNow = Date.now, frozen = realNow()
    Date.now = () => frozen
    try {
      for (const input of words) {
        const r = await (await s.request('/v1/runs', post({ session_id: sid, input, model: 'fixture-model', provider: 'anthropic' }))).json()
        assert.equal(r.status, 'queued'); ids.push(r.run_id)
      }
    } finally { Date.now = realNow }
    assert.equal(sends().length, 1, `${s.kind}: nothing more reaches a busy thread`)
    finishAll(); await settle(ids, 2)
    assert.equal(sends().length, 2, `${s.kind}: three waiting owner messages start exactly one follow-up turn`)
    const input = sends()[1].body.input
    const text = typeof input === 'string' ? input : JSON.stringify(input)
    let at = -1
    for (const word of words) { const next = text.indexOf(typeof input === 'string' ? word : JSON.stringify(word).slice(1, -1)); assert.ok(next > at, `${s.kind}: every message, in order`); at = next }
    assert.equal((text.match(/\[WIZARD_TAPS_V1\]/g) || []).length, 2, `${s.kind}: each tap message keeps its own taps line`)
    for (const id of ids) assert.equal((await (await s.request(`/v1/runs/${id}`)).json()).status, 'running', `${s.kind}: every folded message shows the one turn working`)
    finishAll()
    for (const id of ids) {
      const run = await (await s.request(`/v1/runs/${id}`)).json()
      assert.equal(run.status, 'completed', `${s.kind}: every folded message ends with the one reply`); assert.equal(run.run_id, id)
    }
    await settle(ids, 3)
    assert.equal(sends().length, 2, `${s.kind}: no further turn after the one reply`)
    const history = await (await s.request(`/api/sessions/${sid}/messages?view=wizard`)).json()
    const owner = (history.data || []).filter(m => m.role === 'user').map(m => m.content)
    assert.deepEqual(owner.slice(-3), words, `${s.kind}: the thread shows each message the owner sent, once, in order`)
    // One waiting message: exactly as before, its own words and nothing else.
    const lone = await (await s.request('/v1/runs', post({ session_id: sid, input: 'Synthetic lone follow-up', model: 'fixture-model', provider: 'anthropic' }))).json()
    finishAll(); await settle([lone.run_id], 3)
    assert.equal(sends().length, 3)
    assert.equal(sends()[2].body.input, 'Synthetic lone follow-up', `${s.kind}: a single message is sent unchanged`)
  } finally { for (const run of s.runs.values()) Object.assign(run, { status: 'completed', output: 'Synthetic cleanup' }) }
}
export const queueChecks = {
 'fold-waiting-owner-turns': foldWaitingOwnerTurns,
 'slow-admission': slowAdmission,
 'pending-steer-replay': pendingSteer,
 'queue-busy': s=>exercise(s),
 'queue-restart': s=>exercise(s,true),
 'model-lock': s=>exercise(s,true,true),
 'locked-selector-boundary': lockedSelectorBoundary,
}
