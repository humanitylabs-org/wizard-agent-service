import test from 'node:test';
import assert from 'node:assert/strict';
import {selectWindow,archiveCandidate,createListWindows,slimRow,cardTime,newestFirst} from '../server/session-list-window.mjs';
import {normalizeFull} from '../server/session-list-view.mjs';
const now=1800000000000, old=now/1000-20*86400;
const rows=Array.from({length:130},(_,i)=>({id:`s${i}`,title:`Synthetic ${i}`,source:'wizard-mobile',last_active:old-i,archived:i%2===0,wizard_request_preview:'original '.repeat(50)+(i===129?'needle-beyond-window':''),latest_message:{role:'assistant',content:'reply '.repeat(50),timestamp:old-i}}));
test('newest 50 explicitly archived threads; every open thread stays, however old (wizard-ux#2985)',()=>{
 const r=selectWindow(rows,{now}); assert.equal(r.rows.length,65+50);assert.equal(r.archive_total,65);assert.equal(r.archive_returned,50);assert.equal(r.archive_cursor.after,'s98');
 const archived=rows.filter(s=>s.archived), open=rows.filter(s=>!s.archived);
 assert.deepEqual(r.rows.map(s=>s.id),rows.filter(s=>!s.archived||archived.slice(0,50).includes(s)).map(s=>s.id));
 for(const s of open) assert(r.rows.some(x=>x.id===s.id),`open ${s.id} listed`); // 20 days old and still open: in the list
 assert(!r.rows.some(s=>s.id==='s100'),'the 51st archived thread waits for the archive cursor');
});
test('all lifecycle exceptions survive even when old or archived',()=>{
 const exceptions=['running','queued','submitting','stopping','waiting_for_approval','unknown','failed','interrupted'].map((status,i)=>({...rows[100+i],status}));
 const r=selectWindow(rows.concat(exceptions.map((s,i)=>({...s,id:`exception${i}`}))),{now});
 assert.equal(r.rows.length,123); for(const e of r.rows.filter(s=>s.id.startsWith('exception')))assert.equal(archiveCandidate(normalizeFull(e),now),false);
});
test('shared deferred/restored and client override membership matches groupWork priority',()=>{
 const r=selectWindow(rows,{now,dispositions:{'direct:s129':{deferred:true},'direct:s127':{deferred:false,updatedAt:new Date(now).toISOString()}},overrides:{s125:{restoredAt:new Date(now).toISOString()},s123:{archived:false,deferred:true},s128:{archived:false}}});
 for(const id of ['s129','s127','s125','s123','s128'])assert(r.rows.some(s=>s.id===id),id);
 assert.equal(r.rows.length,66+50);assert.equal(r.archive_total,64);
});
test('search covers original request past 140 and outside initial window',()=>{
 const r=selectWindow(rows,{now,q:'needle-beyond-window'});assert.equal(r.search_total,1);assert.equal(r.rows[0].id,'s129');
});
test('window snapshots bind query/scope, expire, and provide a usable archive cursor',async()=>{
 let clock=now;const page=createListWindows({now:()=>clock,ttl:50});let loads=0;
 const params=new URLSearchParams({window:'archive-50',limit:'25',view:'list'});
 const load=async()=>{loads++;return rows};
 const first=await page({params,scope:'main',load});assert.equal(first.data.length,25);assert(first.has_more);assert(first.archive_cursor);
 const next=new URLSearchParams(params);next.set('offset','25');next.set('snapshot',first.snapshot);
 const second=await page({params:next,scope:'main',load});assert.equal(second.data[0].id,'s25');assert.equal(loads,1);
 const cursor=new URLSearchParams(params);cursor.set('cursor',first.archive_cursor);
 const older=await page({params:cursor,scope:'main',load});assert.equal(older.data.length,15);assert.equal(older.data[0].id,'s100');assert.equal(loads,1);
 await assert.rejects(page({params:next,scope:'other-agent',load}),e=>e.status===409);
 next.set('q','different');await assert.rejects(page({params:next,scope:'main',load}),e=>e.status===409);next.delete('q');
 clock+=51;await assert.rejects(page({params:next,scope:'main',load}),e=>e.status===409);
});
test('fresh full window catches unchanged-time renames, deletion and restore',async()=>{
 const page=createListWindows({now:()=>now}),params=new URLSearchParams({window:'archive-50',view:'list'});
 const first=await page({params,scope:'main',load:async()=>rows});
 const changed=rows.filter(s=>s.id!=='s0').map(s=>s.id==='s100'?{...s,archived:false,status:'failed',title:'renamed old exception'}:s);
 const next=await page({params,scope:'main',load:async()=>changed});
 assert(!next.data.some(s=>s.id==='s0'));assert(next.data.some(s=>s.id==='s100'&&s.title==='renamed old exception'));assert.notEqual(next.snapshot,first.snapshot);
});

test('archive and restore outside page 1 change the next complete membership without timestamp bumps',()=>{
 const recent=Array.from({length:120},(_,i)=>({...rows[0],id:`recent${i}`,archived:false,last_active:now/1000-i,latest_message:{role:'assistant',content:'recent',timestamp:now/1000-i}}));
 const initial=selectWindow([...recent,...rows],{now});
 const changed=recent.map(s=>s.id==='recent110'?{...s,archived:true}:s);
 const next=selectWindow([...changed,...rows],{now,dispositions:{'direct:s129':{deferred:false,updatedAt:new Date(now).toISOString()}}});
 assert(next.rows.some(s=>s.id==='recent110'&&s.archived));
 assert(next.rows.some(s=>s.id==='s129'));
 assert.equal(next.archive_total,initial.archive_total+1);
 assert(initial.rows.some(s=>s.id==='s129')); // an open thread is listed whatever its age
});

test('slim rows keep the routed agent id instead of relabelling them as the main agent', () => {
  assert.equal(slimRow({ id: 'p1', agent: 'philosopher', title: 'x', last_active: '2026-10-25T00:00:00Z' }).agent, 'philosopher');
  assert.equal(slimRow({ id: 'm1', title: 'y', last_active: '2026-10-25T00:00:00Z' }).agent, 'hermes');
});
test('wizard-ux#2985: old open chats stay in the window past 50 newer archived ones, as Sent lists them',async()=>{
 // A box like the report: recent open chats, 60 the owner archived, 23 open ones last active 7.5 to 19 days ago.
 const t=now/1000, D=86400, row=(id,days,archived=false)=>({id,title:id,source:'wizard-mobile',archived,last_active:t-days*D,latest_message:{role:'assistant',content:'x',timestamp:t-days*D}});
 const box=[...Array.from({length:40},(_,i)=>row(`recent${i}`,i*0.15)),...Array.from({length:60},(_,i)=>row(`done${i}`,0.5+i*0.3,true)),...Array.from({length:23},(_,i)=>row(`old${i}`,7.5+i*0.5))];
 const page=createListWindows({now:()=>now}),params=new URLSearchParams({window:'archive-50',view:'list',limit:'100'});
 const out=[]; let p=await page({params,scope:'main',load:async()=>box}); out.push(...p.data);
 while(p.has_more){const q=new URLSearchParams(params);q.set('offset',String(out.length));q.set('snapshot',p.snapshot);p=await page({params:q,scope:'main',load:async()=>box});out.push(...p.data);}
 const ids=new Set(out.map(s=>s.id));
 for(const s of box.filter(s=>!s.archived)) assert(ids.has(s.id),`open ${s.id} is in the list`);
 assert.equal(out.filter(s=>s.archived).length,50); assert.equal(p.archive_total,60); assert(p.archive_cursor,'older archived chats page by cursor');
});
test('wizard-ux#1994: a running helper row with no request clock is timed and sorted by its latest activity',()=>{
 const iso=t=>new Date(t).toISOString(), H=3600e3;
 const helper={id:'helper',title:'Helper follow-through',status:'running',previewAt:iso(now-0.2*H),previewRole:'assistant',activityAt:iso(now-0.2*H),lastUserAt:null,assignedAt:null,requestAt:null,updatedAt:iso(now-7*24*H)};
 const older=(id,h)=>({id,title:'Older '+id,status:null,previewAt:iso(now-h*H),updatedAt:iso(now-h*H)});
 assert.equal(cardTime(helper),helper.previewAt);
 assert.equal(cardTime({...helper,previewAt:null}),helper.activityAt);
 assert.deepEqual([older('o12',12),helper,older('o2',2)].sort(newestFirst).map(s=>s.id),['helper','o2','o12']);
 assert.equal(cardTime({...helper,assignedAt:iso(now-3*H)}),iso(now-3*H),'a request clock still wins for working rows');
 assert.equal(cardTime({status:'failed',requestAt:iso(now-5*H),previewAt:iso(now-H)}),iso(now-5*H));
 for(const status of [null,'completed','submitting','queued','running','stopping','waiting_for_approval','unknown','failed','interrupted'])
  for(const k of ['previewAt','activityAt']) assert.notEqual(cardTime({status,[k]:iso(now-H)}),'',`${status} with only ${k}`);
});
