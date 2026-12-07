import test from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LockedRunBridge, canonicalModelRoute, healSpellingMismatch, runtimeMatches, sessionMessage } from '../server/locked-run-bridge.mjs'
const route = { model:'glm-5-3', provider:'custom:tinfoil-operator' }
const start = body => ({method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':'synthetic-key'},body:JSON.stringify(body)})
const payload = {session_id:'wizard_synthetic', input:'synthetic text', ...route, require_model_lock:true}
const frame = (name,p)=>`event: ${name}\ndata: ${JSON.stringify(p)}\n\n`
const ack = {model:'',provider:'',requested:route,model_lock:'accepted'}
function stream(text) { return new Response(text,{headers:{'Content-Type':'text/event-stream'}}) }

test('an explicit locked send retains its admission route after the thread selector changes',async()=>{
 const admitted={model:'claude-opus-5-5',provider:'anthropic'};
 let stored={...admitted};const calls=[];
 const queued={session_id:'wizard_synthetic',input:'Synthetic admitted work',...admitted,require_model_lock:true};
 const b=new LockedRunBridge({origin:'http://localhost:8865',sessionRoute:()=>stored,log:()=>{},fetchImpl:async(_,init)=>{
  const body=JSON.parse(init.body);calls.push(body);
  return stream(frame('run.started',{run_id:'run_delayed',runtime:{model:body.model,provider:body.provider,model_lock:'accepted'}}))
 }});
 // A later picker edit is not authority to rewrite already admitted work.
 stored={model:'claude-sonnet-5-5',provider:'anthropic'};
 const response=await b.fetch('http://localhost:8865/v1/runs',start(queued));
 assert.equal((await response.json()).runtime.model,admitted.model);
 assert.equal(calls[0].model,admitted.model);assert.equal(calls[0].provider,admitted.provider)
});
test('native lock endpoint, not unguarded v1/runs, creates a controllable native run',async()=>{
 const calls=[];const bridge=new LockedRunBridge({origin:'http://127.0.0.1:8865',fetchImpl:async(url,init)=>{
  calls.push({url,body:JSON.parse(init.body),signal:init.signal});
  return stream(frame('run.started',{run_id:'run_synthetic',runtime:ack})+frame('run.completed',{runtime:{model:route.model,provider:'custom',requested:route}}))
 }});
 const r=await bridge.fetch('http://127.0.0.1:8865/v1/runs',start(payload));assert.equal(r.status,202);assert.equal((await r.json()).run_id,'run_synthetic');
 assert.equal(calls.length,1);assert(calls[0].url.endsWith('/api/sessions/wizard_synthetic/chat/stream'));
 assert.equal(calls[0].body.message,'synthetic text');assert.equal(calls[0].body.require_model_lock,true);assert.equal(calls[0].signal,undefined);
 assert.equal(calls[0].body.provider,route.provider)
});
test('Responses user-message input keeps text and image parts in native session chat',()=>{
 const image={type:'image_url',image_url:{url:'data:image/png;base64,synthetic'}};
 assert.deepEqual(sessionMessage([{role:'user',content:[{type:'text',text:'synthetic'},image]}]),[{type:'text',text:'synthetic'},image]);
 assert.deepEqual(sessionMessage([{role:'user',content:'first'},{role:'user',content:[image]}]),[{type:'text',text:'first'},image]);
 assert.throws(()=>sessionMessage([{role:'system',content:'synthetic'}]),/user messages only/);
});

test('older client inherits persisted selector lock before admission',async()=>{
 let received; const b=new LockedRunBridge({origin:'http://localhost:8865',sessionRoute:()=>route,fetchImpl:async(_,init)=>{received=JSON.parse(init.body);return stream(frame('run.started',{run_id:'run_old_client',runtime:ack}))}});
 await b.fetch('http://localhost:8865/v1/runs',start({session_id:'wizard_synthetic',input:'synthetic'}));assert.equal(received.provider,route.provider);assert.equal(received.model,route.model)
});
test('stale Opus sends retain the confirmed non-Opus route throughout launch and runtime checks',async()=>{
 for (const model of ['claude-opus-5-5','claude-opus-5-5[1m]','claude-opus-4-6']) {
  const stored={model:'claude-sonnet-5-5',provider:'anthropic'};const calls=[];const logs=[];
  const actual={...stored,model_lock:'confirmed'};
  const b=new LockedRunBridge({origin:'http://localhost:8865',sessionRoute:()=>stored,log:line=>logs.push(line),fetchImpl:async(url,init)=>{
   if (!init?.method) return new Response(JSON.stringify({status:'completed',output:'OK',runtime:actual}),{headers:{'Content-Type':'application/json'}});
   calls.push(JSON.parse(init.body));
   return stream(frame('run.started',{run_id:'run_clamped',runtime:{...stored,model_lock:'accepted'}})+frame('run.completed',{runtime:actual}))
  }});
  const response=await b.fetch('http://localhost:8865/v1/runs',start({session_id:'wizard_synthetic',input:'Reply OK',model,provider:'anthropic'}));
  assert.equal(response.status,202);assert.equal((await response.json()).runtime.model,stored.model);
  await Promise.all([...b.streams]);
  assert.equal(calls.length,1);assert.equal(calls[0].model,stored.model);assert.equal(calls[0].provider,stored.provider);
  assert.equal([...b.entries.values()][0].state,'completed');assert.equal(logs.length,1);
  const completed=await (await b.fetch('http://localhost:8865/v1/runs/run_clamped')).json();
  assert.equal(completed.status,'completed');assert.equal(completed.output,'OK');assert.equal(completed.runtime.model,stored.model);
 }
});
test('a deliberate Opus pick updates the stored route before sending and is honored',async()=>{
 let stored={model:'claude-sonnet-5-5',provider:'anthropic'};const calls=[];const logs=[];
 const b=new LockedRunBridge({origin:'http://localhost:8865',sessionRoute:()=>stored,log:line=>logs.push(line),fetchImpl:async(_,init)=>{
  const body=JSON.parse(init.body);calls.push(body);
  return stream(frame('run.started',{run_id:'run_deliberate',runtime:{model:body.model,provider:body.provider,model_lock:'accepted'}}))
 }});
 // The model endpoint persists the picker selection before setThreadModel resolves.
 stored={model:'claude-opus-5-5',provider:'anthropic'};
 const response=await b.fetch('http://localhost:8865/v1/runs',start({session_id:'wizard_synthetic',input:'Reply OK',...stored}));
 assert.equal((await response.json()).runtime.model,stored.model);assert.equal(calls[0].model,stored.model);assert.equal(logs.length,0)
});
test('no stored route, stored Opus, and explicit non-Opus routes keep their existing behavior',async()=>{
 const sonnet={model:'claude-sonnet-5-5',provider:'anthropic'};const opus={model:'claude-opus-5-5[1m]',provider:'anthropic'};
 for (const [stored,explicit] of [[null,opus],[opus,opus],[opus,sonnet],[sonnet,route]]) {
  const calls=[];const logs=[];const b=new LockedRunBridge({origin:'http://localhost:8865',sessionRoute:()=>stored,log:line=>logs.push(line),fetchImpl:async(url,init)=>{
   const body=JSON.parse(init.body);calls.push({url,body});
   if (!stored) return new Response('{}');
   return stream(frame('run.started',{run_id:'run_unchanged',runtime:{...explicit,model_lock:'accepted'}}))
  }});
  await b.fetch('http://localhost:8865/v1/runs',start({session_id:'wizard_synthetic',input:'Reply OK',...explicit}));
  assert.equal(calls[0].body.model,explicit.model);assert.equal(calls[0].body.provider,explicit.provider);assert.equal(logs.length,0);
  if (!stored) assert.equal(calls[0].url,'http://localhost:8865/v1/runs')
 }
});
test('clamping does not accept an actual Opus runtime against a stored Sonnet lock',async()=>{
 const stored={model:'claude-sonnet-5-5',provider:'anthropic'};
 const b=new LockedRunBridge({origin:'http://localhost:8865',sessionRoute:()=>stored,log:()=>{},fetchImpl:async()=>stream(frame('run.started',{run_id:'run_wrong_opus',runtime:{model:'claude-opus-5-5',provider:'anthropic',model_lock:'accepted'}}))});
 await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start({session_id:'wizard_synthetic',input:'Reply OK',model:'claude-opus-5-5',provider:'anthropic'})),/acknowledge/)
});
test('requested provider cannot override contradictory actual provider',()=>{
 assert.equal(runtimeMatches({model:route.model,provider:'different-provider',requested:route},route),false);
 assert.equal(runtimeMatches({model:route.model,provider:'custom',requested:route},route),true);
 assert.equal(runtimeMatches({model:route.model,provider:'custom',requested:{...route,provider:'custom:other'}},route),false)
});
test('wrong admission lock fails and never uses a fallback endpoint',async()=>{
 const calls=[];const b=new LockedRunBridge({origin:'http://localhost:8865',fetchImpl:async(url)=>{calls.push(url);return stream(frame('run.started',{run_id:'run_bad',runtime:{...ack,provider:'public-provider'}}))}});
 await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),/acknowledge/);assert.equal(calls.length,1)
});
test('network uncertainty blocks replay rather than duplicate inference',async()=>{
 let calls=0;const b=new LockedRunBridge({origin:'http://localhost:8865',fetchImpl:async()=>{calls++;throw Error('network lost')}});
 await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),/network lost/);
 await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),/uncertain/);assert.equal(calls,1)
});
test('durable acknowledgement replays after restart without a second call',async()=>{
 const dir=mkdtempSync(join(process.env.TMPDIR||tmpdir(),'model-lock-test-'));
 try {
  const p=join(dir,'admissions.json');let calls=0;
  const raw=async()=>{calls++;return stream(frame('run.started',{run_id:'run_durable',runtime:ack}))};
  const b=new LockedRunBridge({origin:'http://localhost:8865',statePath:p,fetchImpl:raw});await b.fetch('http://localhost:8865/v1/runs',start(payload));
  const b2=new LockedRunBridge({origin:'http://localhost:8865',statePath:p,fetchImpl:raw});const r=await b2.fetch('http://localhost:8865/v1/runs',start(payload));
  assert.equal(r.headers.get('Idempotency-Replayed'),'true');assert.equal((await r.json()).run_id,'run_durable');assert.equal(calls,1)
  await assert.rejects(b2.fetch('http://localhost:8865/v1/runs',start({...payload,model:'different-model'})),/different selected/)
 } finally {rmSync(dir,{recursive:true,force:true})}
});
test('observed native usage runtime is projected and mismatches are failed visibly',async()=>{
 const b=new LockedRunBridge({origin:'http://localhost:8865',fetchImpl:async()=>new Response(JSON.stringify({status:'completed',output:'synthetic',usage:{runtime:{model:route.model,provider:'custom',requested:route,model_lock:'confirmed'}}}),{headers:{'Content-Type':'application/json'}})});
 b.entries.set('fixture',{runId:'run_actual',...route});
 let r=await b.fetch('http://localhost:8865/v1/runs/run_actual');let value=await r.json();assert.equal(value.runtime.model_lock,'confirmed');assert.equal(value.status,'completed');
 b.entries.get('fixture').provider='different-provider';r=await b.fetch('http://localhost:8865/v1/runs/run_actual');value=await r.json();assert.equal(value.status,'failed');assert.equal(value.output,null)
});

test('unknown stream or rejected upstream never drops the lock',async()=>{
 const b=new LockedRunBridge({origin:'http://localhost:8865',fetchImpl:async()=>new Response('no',{status:503})});
 await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),/rejected before execution/)
});

// 17 Oct 2026 incident: a gateway restart cut six of James's sends mid-request; "uncertain" then failed them permanently.
test('connection refused means never sent, so the queue may retry it without a duplicate',async()=>{
 let calls=0;const b=new LockedRunBridge({origin:'http://localhost:8865',fetchImpl:async()=>{calls++;if(calls===1)throw new TypeError('fetch failed',{cause:Object.assign(Error('connect'),{code:'ECONNREFUSED'})});return stream(frame('run.started',{run_id:'run_after_restart',runtime:ack}))}});
 await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),TypeError);
 const r=await b.fetch('http://localhost:8865/v1/runs',start(payload));assert.equal((await r.json()).run_id,'run_after_restart');assert.equal(calls,2)
});
test('uncertain send waits retriably, then replays once Hermes provably never recorded it',async()=>{
 let calls=0;const probes=[];
 const b=new LockedRunBridge({origin:'http://localhost:8865',uncertainSettleMs:0,
  deliveryProbe:(sid,since,text)=>{probes.push([sid,text]);return false},
  fetchImpl:async()=>{calls++;if(calls===1)throw Error('socket hang up');return stream(frame('run.started',{run_id:'run_replayed',runtime:ack}))}});
 await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),/socket hang up/);
 const r=await b.fetch('http://localhost:8865/v1/runs',start(payload));assert.equal((await r.json()).run_id,'run_replayed');
 assert.equal(calls,2);assert.deepEqual(probes,[['wizard_synthetic','synthetic text']])
});
test('uncertain send that Hermes did record is never replayed',async()=>{
 let calls=0;const b=new LockedRunBridge({origin:'http://localhost:8865',uncertainSettleMs:0,deliveryProbe:()=>true,fetchImpl:async()=>{calls++;throw Error('socket hang up')}});
 await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),/socket hang up/);
 await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),/uncertain/);assert.equal(calls,1)
});
test('uncertain send inside the settle window or with an unreadable transcript stays retriable (503), never terminal',async()=>{
 for (const opts of [{uncertainSettleMs:60_000,deliveryProbe:()=>false},{uncertainSettleMs:0,deliveryProbe:()=>null}]) {
  let calls=0;const b=new LockedRunBridge({origin:'http://localhost:8865',...opts,fetchImpl:async()=>{calls++;throw Error('socket hang up')}});
  await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),/socket hang up/);
  await assert.rejects(b.fetch('http://localhost:8865/v1/runs',start(payload)),e=>e.status===503);assert.equal(calls,1)
 }
});
test('a finished locked turn hands its transcript to onCompleted so sent files are kept at once (issue 556)',async()=>{
 const seen=[];const transcript=[{role:'user',content:'send the samples'},{role:'assistant',content:'MEDIA:/synthetic/cache/audio/a.mp3'}];
 const b=new LockedRunBridge({origin:'http://localhost:8865',log:()=>{},onCompleted:(entry,p)=>seen.push([entry.runId,p.messages]),fetchImpl:async()=>
  stream(frame('run.started',{run_id:'run_sent_files',runtime:ack})+frame('run.completed',{messages:transcript,runtime:{model:route.model,provider:'custom',requested:route}}))});
 await b.fetch('http://localhost:8865/v1/runs',start(payload));await Promise.all([...b.streams]);
 assert.deepEqual(seen,[['run_sent_files',transcript]]);
 const failing=new LockedRunBridge({origin:'http://localhost:8865',log:()=>{},onCompleted:()=>{throw new Error('synthetic')},fetchImpl:async()=>
  stream(frame('run.started',{run_id:'run_sent_files_2',runtime:ack})+frame('run.completed',{runtime:{model:route.model,provider:'custom',requested:route}}))});
 await failing.fetch('http://localhost:8865/v1/runs',start(payload));await Promise.all([...failing.streams]);
 assert.equal([...failing.entries.values()][0].state,'completed','a failing keeper never breaks the turn')
});

// Issue 874: the picker's dotted Fable id (claude-fable-5.1) runs on Hermes as claude-fable-5-1.
const fable = { model: 'claude-fable-5.1', provider: 'anthropic' }
test('a dotted Claude Fable lock is sent with the dashed id Hermes runs and reports (issue 874)', async () => {
 const calls = []
 const b = new LockedRunBridge({ origin: 'http://localhost:8865', log: () => {}, fetchImpl: async (_, init) => {
  const body = JSON.parse(init.body); calls.push(body)
  return stream(frame('run.started', { run_id: 'run_fable', runtime: { model: '', provider: '', requested: { model: body.model, provider: body.provider }, model_lock: 'accepted' } })
   + frame('run.completed', { runtime: { model: 'claude-fable-5-1', provider: 'anthropic', model_lock: 'confirmed' } }))
 } })
 const r = await b.fetch('http://localhost:8865/v1/runs', start({ session_id: 'wizard_synthetic', input: 'synthetic text', ...fable, require_model_lock: true }))
 assert.equal(r.status, 202)
 assert.equal(calls[0].model, 'claude-fable-5-1'); assert.equal(calls[0].provider, 'anthropic')
 await Promise.all([...b.streams])
 assert.equal([...b.entries.values()][0].state, 'completed')
})
test('a thread whose stored route is the dotted Fable id heals on its next send (issue 874)', async () => {
 const calls = []
 const b = new LockedRunBridge({ origin: 'http://localhost:8865', sessionRoute: () => ({ ...fable }), log: () => {}, fetchImpl: async (_, init) => {
  const body = JSON.parse(init.body); calls.push(body)
  return stream(frame('run.started', { run_id: 'run_stored', runtime: { model: body.model, provider: body.provider, model_lock: 'accepted' } }))
 } })
 await b.fetch('http://localhost:8865/v1/runs', start({ session_id: 'wizard_synthetic', input: 'synthetic text' }))
 assert.equal(calls[0].model, 'claude-fable-5-1')
})
test('only Claude ids on the Anthropic route change; Opus, ChatGPT, Tinfoil and other routes keep theirs (issue 874)', () => {
 for (const kept of [{ model: 'claude-opus-5-5', provider: 'anthropic' }, { model: 'gpt-5.5', provider: 'openai-codex' }, route,
  { model: 'anthropic/claude-fable-5.1', provider: 'openrouter' }, { model: 'claude-sonnet-4.5', provider: 'copilot' }])
  assert.equal(canonicalModelRoute(kept), kept)
 assert.deepEqual(canonicalModelRoute({ ...fable, version: 3 }), { model: 'claude-fable-5-1', provider: 'anthropic', version: 3 })
 assert.equal(canonicalModelRoute({ model: 'claude-fable-5.1', provider: 'claude-subscription-directsdk-experimental' }).model, 'claude-fable-5-1')
})
test('runtimeMatches treats the dotted and dashed spelling of one Claude model as the same model (issue 874)', () => {
 assert.equal(runtimeMatches({ model: 'claude-fable-5-1', provider: 'anthropic' }, fable), true)
 assert.equal(runtimeMatches({ model: 'claude-opus-5-5', provider: 'anthropic' }, fable), false)
 assert.equal(runtimeMatches({ model: 'claude-fable-5-1', provider: 'openrouter' }, fable), false)
 assert.equal(runtimeMatches({ model: 'gpt-5-5', provider: 'openai-codex' }, { model: 'gpt-5.5', provider: 'openai-codex' }), false)
})
test('a run Hermes failed only on the Fable spelling is reported completed; real mismatches still fail (issue 874)', async () => {
 const mismatch = (expected, actual, provider = 'anthropic') => ({ status: 'failed', output: null,
  error: `confirmed model lock runtime mismatch: expected provider=${provider} model=${expected}; actual provider=${provider} model=${actual}` })
 let answer = mismatch('claude-fable-5.1', 'claude-fable-5-1')
 const b = new LockedRunBridge({ origin: 'http://localhost:8865', fetchImpl: async () => new Response(JSON.stringify(answer), { headers: { 'Content-Type': 'application/json' } }) })
 let value = await (await b.fetch('http://localhost:8865/v1/runs/run_fable')).json()
 assert.equal(value.status, 'completed'); assert.equal(value.error, undefined)
 answer = mismatch('claude-fable-5.1', 'claude-opus-5-5')
 value = await (await b.fetch('http://localhost:8865/v1/runs/run_fable')).json()
 assert.equal(value.status, 'failed')
 assert.equal(healSpellingMismatch({ status: 'failed', error: { message: mismatch('claude-fable-5.1', 'claude-fable-5-1').error } }).status, 'completed')
 assert.equal(healSpellingMismatch(mismatch('gpt-5.5', 'gpt-5-5', 'openai-codex')), null)
})
test('a Fable send journalled with the dotted id before the upgrade replays under its key (issue 874)', async () => {
 let calls = 0
 const b = new LockedRunBridge({ origin: 'http://localhost:8865', log: () => {}, fetchImpl: async () => { calls++; return stream('') } })
 const body = { session_id: 'wizard_synthetic', input: 'synthetic text', ...fable, require_model_lock: true }
 const key = createHash('sha256').update('wizard_synthetic\0synthetic-key').digest('hex')
 b.entries.set(key, { sessionId: 'wizard_synthetic', ...fable, runId: 'run_old', state: 'running', createdAt: Date.now(),
  requestHash: createHash('sha256').update(JSON.stringify({ ...body, ...fable })).digest('hex') })
 const r = await b.fetch('http://localhost:8865/v1/runs', start(body))
 assert.equal(r.headers.get('Idempotency-Replayed'), 'true'); assert.equal((await r.json()).run_id, 'run_old'); assert.equal(calls, 0)
})
