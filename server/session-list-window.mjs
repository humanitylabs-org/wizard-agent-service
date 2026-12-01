// Opt-in list windows. Membership is pinned after effective lifecycle projection,
// never guessed from raw SQLite archived flags. No auth or agent discovery here.
import { randomUUID, createHash } from 'node:crypto';
import { normalizeFull, clean } from './session-list-view.mjs';
const DAY = 864e5;
// The owner's Auto-archive choice (box-wide ui-preferences): 1, 3, 7, 14 or 30 days, or 0 = never by age.
export const archiveDaysOf = v => Number.isInteger(v) && [0, 1, 3, 7, 14, 30].includes(v) ? v : 7;
const priority = new Set(['submitting','queued','running','stopping','waiting_for_approval','unknown','failed','interrupted']);
const time = v => Date.parse(v ?? '');
const first = (...vs) => vs.find(v => Number.isFinite(time(v))) || '';
// A working/failed row is timed by its request; with no request clock (helper follow-through on machine turns,
// wizard-ux#1994) it falls back to its latest activity, so it never sorts below older rows. Same rule as UX cardAt.
const activityTime = s => first(s.previewAt,s.activityAt,s.lastUserAt,s.updatedAt);
export const cardTime = s => priority.has(s.status) && !['waiting_for_approval','unknown'].includes(s.status)
  ? first(s.assignedAt,s.requestAt,s.lastUserAt,s.previewRole === 'user' ? s.previewAt : undefined) || activityTime(s)
  : activityTime(s);
export const newestFirst = (a,b) => {
  const x=time(cardTime(a)), y=time(cardTime(b));
  return Number.isFinite(x) !== Number.isFinite(y) ? Number.isFinite(x) ? -1 : 1 : (Number.isFinite(x) ? y-x : 0) || a.title.localeCompare(b.title);
};
const latestArchiveActivity = s => Math.max(...[s.restoredAt,s.assignedAt,s.previewAt,s.requestAt,s.activityAt,s.lastUserAt,s.updatedAt].map(time).filter(Number.isFinite));
export function archiveCandidate(s, now=Date.now(), days=7) {
  if (s.hidden || priority.has(s.status) || (!s.archived && s.background) || (s.deferred && !s.archived)) return false;
  const latest=latestArchiveActivity(s);
  return s.archived || (days > 0 && Number.isFinite(latest) && latest <= now-days*DAY);
}
export function clientOverrides(raw) {
  if (!raw) return {};
  if (raw.length > 32000) throw Object.assign(new Error('list overrides too large'),{status:400});
  let value; try { value=JSON.parse(raw); } catch { throw Object.assign(new Error('invalid list overrides'),{status:400}); }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw Object.assign(new Error('invalid list overrides'),{status:400});
  const out=Object.create(null);
  for(const [id,v] of Object.entries(value)) {
    if (!/^[A-Za-z0-9._:-]{1,256}$/.test(id) || !v || typeof v !== 'object') continue;
    out[id]={};
    for(const k of ['archived','deferred']) if(typeof v[k]==='boolean') out[id][k]=v[k];
    if(Number.isFinite(time(v.restoredAt))) out[id].restoredAt=v.restoredAt;
  }
  return out;
}
// Issue 761: list snapshot rows are shared and read-only, and most are the same objects from one build to the next, so
// with `reuseNormalized` (the immutable snapshot only) each keeps its normalized form; every selection gets its own
// shallow copy to apply dispositions and overrides to. Callers whose rows can change in place leave it off.
const normalized=new WeakMap();
const normalizedOf=raw=>{
  if(!raw || typeof raw!=='object') return normalizeFull(raw);
  let s=normalized.get(raw);
  if(s===undefined) { s=normalizeFull(raw); normalized.set(raw,s); }
  return s && {...s};
};
export function selectWindow(rows, {dispositions={}, overrides={}, now=Date.now(), q='', archiveDays=7, onAgeBoundary, reuseNormalized=false}={}) {
  const days=archiveDaysOf(archiveDays);
  const entries=rows.map(raw=>({raw,s:reuseNormalized ? normalizedOf(raw) : normalizeFull(raw)})).filter(x=>x.s && !x.s.hidden);
  for(const {s} of entries) {
    const d=dispositions[`direct:${s.id}`];
    if(d) { if(d.deferred) s.deferred=true; else s.restoredAt=d.updatedAt; }
    const o=overrides[s.id];
    if(o) {
      // Local restored timestamps expire when a new turn or explicit archive supersedes them.
      const latest=Math.max(...[s.lastUserAt,s.lastAssistantAt,s.activityAt].map(time).filter(Number.isFinite));
      if(o.restoredAt && !s.archived && (!Number.isFinite(latest)||latest<time(o.restoredAt))) s.restoredAt=o.restoredAt;
      for(const k of ['archived','deferred']) if(typeof o[k]==='boolean') s[k]=o[k];
    }
  }
  // Stable projected rows can reuse their selection only until the next exact
  // age transition. Owner dispositions/overrides are already applied above.
  if (onAgeBoundary && days > 0) for (const {s} of entries) {
    if (s.archived || priority.has(s.status) || s.background || s.deferred) continue;
    const boundary=latestArchiveActivity(s)+days*DAY;
    if (Number.isFinite(boundary) && boundary>now) onAgeBoundary(boundary);
  }
  // Same order as newestFirst, with each row's time parsed once instead of in every comparison (issue 761).
  for(const x of entries) x.t=time(cardTime(x.s));
  entries.sort((a,b)=>Number.isFinite(a.t) !== Number.isFinite(b.t) ? Number.isFinite(a.t) ? -1 : 1 : (Number.isFinite(a.t) ? b.t-a.t : 0) || a.s.title.localeCompare(b.s.title));
  const archived=entries.filter(x=>archiveCandidate(x.s,now,days));
  if(q) {
    const words=q.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const matches=entries.filter(({raw,s})=> {
      const hay=[s.title,s.preview,clean(raw.wizard_request_preview),clean(raw.last_user_message?.content),clean(raw.latest_message?.content),clean(raw.wizard_search_text)].join(' ').toLowerCase();
      return raw.wizard_search_match === true || words.every(w=>hay.includes(w));
    });
    return {rows:matches.map(x=>x.raw), archive_total:archived.length, search_total:matches.length};
  }
  const keep=new Set(archived.slice(0,50).map(x=>x.s.id));
  return {rows:entries.filter(x=>!archiveCandidate(x.s,now,days)||keep.has(x.s.id)).map(x=>x.raw), archiveRows:archived.map(x=>x.raw), archive_total:archived.length,
    archive_returned:Math.min(50,archived.length), archive_cursor:archived.length>50 ? {after:archived[49].s.id, remaining:archived.length-50} : null};
}
export function slimRow(raw) {
  const s=normalizeFull(raw);
  return {id:s.id,agent:s.agent || s.agent_id || 'hermes',title:s.title,preview:s.preview.slice(0,160),status:s.status,...(s.queueReason?{queueReason:s.queueReason}:{}),cardTime:cardTime(s),archived:s.archived};
}
// Chats channels (issue 440): `channel=<id>` lists that channel's threads oldest-first. `members` is the
// channel's member id Set for this agent (null: no such channel here, or the channel store is off).
const startedAt = (raw, s) => {
  const v = raw.wizard_started_at ?? raw.started_at ?? raw.created_at;
  const t = typeof v === 'number' && isFinite(v) ? (Math.abs(v) < 1e12 ? v * 1000 : v) : time(v);
  return Number.isFinite(t) ? t : time(first(s.requestAt, s.lastUserAt, s.updatedAt));
};
export function selectChannel(rows, members) {
  const entries=rows.map(raw=>({raw,s:normalizeFull(raw)})).filter(x=>x.s && !x.s.hidden && members.has(x.s.id));
  for (const x of entries) x.t=startedAt(x.raw, x.s);
  entries.sort((a,b)=>Number.isFinite(a.t)!==Number.isFinite(b.t) ? (Number.isFinite(a.t)?-1:1) : (Number.isFinite(a.t)?a.t-b.t:0) || a.s.id.localeCompare(b.s.id));
  return {rows:entries.map(x=>x.raw), archive_total:0, archive_returned:0, archive_cursor:null};
}
// The selection's version for immutable snapshot rows (issue 761): every row's JSON is kept with the row, so a poll
// hashes the strings again instead of serialising thousands of unchanged rows. Any change to a row or to the
// selection's order, membership or counts still changes it.
const rowJson=new WeakMap();
const jsonOf=row=>{
  if(!row || typeof row!=='object') return JSON.stringify(row);
  let text=rowJson.get(row);
  if(text===undefined) { text=JSON.stringify(row); rowJson.set(row,text); }
  return text;
};
function selectionBuild(selected) {
  const hash=createHash('sha256');
  const {rows,archiveRows,...meta}=selected;
  hash.update(JSON.stringify(meta));
  for(const [name,list] of [['rows',rows],['archiveRows',archiveRows]]) {
    hash.update(`\u0000${name}:${Array.isArray(list) ? list.length : -1}`);
    for(const row of list ?? []) { hash.update('\u0001'); hash.update(jsonOf(row)); }
  }
  return hash.digest('hex').slice(0,24);
}
export function createListWindows({ now=Date.now, ttl=30000, archiveDays=() => 7, reuseSelections=false }={}) {
  const snapshots=new Map(), selections=new Map();
  return async function page({params, scope, load, dispositions={}, members=null}) {
    const channel=params.get('channel');
    if(channel!==null) return channelPage({params, scope, load, members, channel});
    const slim=params.get('fields')==='slim';
    const offset=Number(params.get('offset')||0), limit=Math.min(slim?500:100,Math.max(1,Number(params.get('limit')||100)));
    const days=archiveDaysOf(archiveDays());
    const signature=JSON.stringify([days,scope,params.get('window')||'',params.get('q')||'',params.get('overrides')||'',params.get('fields')||'']);
    const cursor=params.get('cursor'), cursorParts=cursor?.split(':'), archiveOffset=cursor ? Number(cursorParts?.[1]) : 0;
    if(cursor && (cursorParts.length!==2 || params.has('q') || params.get('window')!=='archive-50' || !Number.isInteger(archiveOffset) || archiveOffset<50)) throw Object.assign(new Error('invalid cursor'),{status:400});
    const id=cursor ? cursorParts[0] : params.get('snapshot'), at=now();
    let snap=(offset>0 || cursor) && snapshots.get(id);
    if((offset>0 || cursor) && (!snap || snap.expiresAt<at || snap.signature!==signature)) throw Object.assign(new Error('session listing snapshot expired'),{status:409});
    if(!snap) {
      const source=await load(), key=JSON.stringify([signature,dispositions]);
      let selection=reuseSelections && selections.get(key);
      // Opt-in only for immutable list snapshots. The page/cursor itself remains
      // fresh; skip re-normalizing/sorting/hashing every off-window row on a poll.
      if (!selection || selection.source!==source || at<selection.at || at>=selection.until) {
        let until=at+ttl;
        const selected=selectWindow(source,{dispositions,overrides:clientOverrides(params.get('overrides')),now:at,q:params.get('q')||'',archiveDays:days,reuseNormalized:reuseSelections,
          onAgeBoundary: boundary => { until=Math.min(until,boundary) }});
        const build=reuseSelections ? selectionBuild(selected) : createHash('sha256').update(JSON.stringify(selected)).digest('hex').slice(0,24);
        if(slim) { selected.rows=selected.rows.map(slimRow); selected.archiveRows=selected.archiveRows?.map(slimRow) }
        selection={source,at,until,selected,build};
        if (reuseSelections) {
          selections.set(key,selection);
          for (const [k,v] of selections) if (v.until<=at || selections.size>32) selections.delete(k);
        }
      }
      snap={...selection.selected,build:selection.build,id:randomUUID(),signature,expiresAt:now()+ttl};
      snapshots.set(snap.id,snap);
      for(const [key,v] of snapshots) if(v.expiresAt<at || snapshots.size>32) snapshots.delete(key);
    }
    const {rows,archiveRows,...meta}=snap;
    const data=cursor ? archiveRows.slice(archiveOffset,archiveOffset+(slim?500:50)) : rows.slice(offset,offset+limit);
    const nextArchive=cursor ? archiveOffset+data.length : 50;
    return {object:'list',data,limit,offset,build:snap.build,...(slim?{fields:'slim',account_scope:scope}:{}),has_more:cursor ? false : offset+data.length<rows.length,snapshot:snap.id,
      window:'archive-50',window_projected:true,archive_total:meta.archive_total,archive_returned:meta.archive_returned,
      archive_cursor:!params.get('q') && nextArchive<meta.archive_total ? `${snap.id}:${nextArchive}` : null,search_total:meta.search_total};
  };
  // Same offset paging and 30-second snapshot rules as the archive window; no archive cursor.
  async function channelPage({params, scope, load, members, channel}) {
    if(!members) throw Object.assign(new Error('channel not found'),{status:404});
    if(params.has('cursor') || params.has('q') || params.get('fields')==='slim') throw Object.assign(new Error('invalid channel listing'),{status:400});
    const offset=Number(params.get('offset')||0), limit=Math.min(100,Math.max(1,Number(params.get('limit')||100)));
    const signature=JSON.stringify(['channel',scope,channel]), at=now();
    let snap=offset>0 && snapshots.get(params.get('snapshot'));
    if(offset>0 && (!snap || snap.expiresAt<at || snap.signature!==signature)) throw Object.assign(new Error('session listing snapshot expired'),{status:409});
    if(!snap) {
      const selected=selectChannel(await load(), members);
      snap={...selected,build:createHash('sha256').update(JSON.stringify(selected)).digest('hex').slice(0,24),id:randomUUID(),signature,expiresAt:now()+ttl};
      snapshots.set(snap.id,snap);
      for(const [key,v] of snapshots) if(v.expiresAt<at || snapshots.size>32) snapshots.delete(key);
    }
    const data=snap.rows.slice(offset,offset+limit);
    return {object:'list',data,limit,offset,build:snap.build,has_more:offset+data.length<snap.rows.length,snapshot:snap.id,
      window:'channel',channel,order:'oldest',channel_total:snap.rows.length,window_projected:true};
  }
}
