// Chats list v1. Keep the display normalizer in parity with wizard-ux web/live.js.
const WORKING = new Set(['submitting', 'queued', 'running', 'stopping']);
const ALIASES = { started: 'running', accepted: 'queued', pending: 'queued', waiting: 'waiting_for_approval' };
  const iso = v => {
    if (typeof v === 'number' && isFinite(v)) return new Date(Math.abs(v) < 1e12 ? v * 1000 : v).toISOString();
    const p = Date.parse(String(v ?? '')); return isFinite(p) ? new Date(p).toISOString() : new Date(0).toISOString();
  };
  const optIso = v => { if (v == null || v === '') return undefined; const s = iso(v); return s === new Date(0).toISOString() ? undefined : s; };
  const text = v => {
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return v.map(p => typeof p === 'string' ? p : p?.text || '').join(' ');
    if (v && typeof v === 'object') return text(v.content ?? v.text ?? '');
    return '';
  };
  const chipLabel = raw => {
    try {
      const files = JSON.parse(raw);
      if (!Array.isArray(files) || !files.length) return ' ';
      const voice = files.every(f => /^audio\//.test(f.mime || '') || /^wizard-voice-/.test(f.filename || ''));
      if (voice) return ' 🎙 Voice note ';
      const img = files.every(f => /^image\//.test(f.mime || ''));
      return img ? ` 🖼 ${files.length === 1 ? 'Photo' : files.length + ' photos'} ` : ` 📎 ${files.length === 1 ? (files[0].filename || 'File') : files.length + ' files'} `;
    } catch (e) { return ' '; }
  };
  // clean() runs on each row's latest and last owner message on every list snapshot build (issue 584), and those
  // messages rarely change between builds, so long inputs keep their result. The memo is bounded by total characters.
  const CLEAN_MEMO = new Map(), CLEAN_MEMO_CHARS = 8_000_000, CLEAN_MEMO_MIN = 200;
  let cleanMemoChars = 0;
  const clean = s => {
    const input = String(s || '');
    if (input.length < CLEAN_MEMO_MIN || input.length > CLEAN_MEMO_CHARS / 8) return cleanText(input);
    const kept = CLEAN_MEMO.get(input);
    if (kept !== undefined) return kept;
    const out = cleanText(input);
    CLEAN_MEMO.set(input, out); cleanMemoChars += input.length;
    while (cleanMemoChars > CLEAN_MEMO_CHARS) { const [oldest] = CLEAN_MEMO.keys(); cleanMemoChars -= oldest.length; CLEAN_MEMO.delete(oldest); }
    return out;
  };
  const cleanText = s => s
    .replace(/\[WIZARD_FILES_V1\]\s*([\s\S]*?)\s*\[\/WIZARD_FILES_V1\]/g, (_, j) => chipLabel(j))
    .replace(/\[WIZARD_FILE_CHIPS_V1\]\s*([\s\S]*?)\s*\[\/WIZARD_FILE_CHIPS_V1\]/g, (_, j) => chipLabel(j))
    // A preview cut inside an attachment marker (no closer): drop the rest, and any stray or odd-spelt marker, before
    // the steps below turn its underscores into spaces; the list's file-marker guard refuses any marker left (wizard-ux issue 2055).
    .replace(/\[[\s_-]*WIZARD[\s_-]*FILES[\s_-]*V1[\s_-]*\][\s\S]*$/i, ' ')
    .replace(/\[[\s_-]*\/[\s_-]*WIZARD[\s_-]*FILES[\s_-]*V1[\s_-]*\]/gi, ' ')
    .replace(/\[WIZARD_IMAGE_INTENT_V1\][\s\S]*?\[\/WIZARD_IMAGE_INTENT_V1\]/g, ' ')
    .replace(/\[WIZARD_TWEAK_V1\](?:[\s\S]*?\[\/WIZARD_TWEAK_V1\]|[\s\S]*$)/g, ' ') // a reply's tweak card (wizard-ux core/chat-kit.js tweakIds); unterminated: to the end
    .replace(/\[WIZARD_ACTION_V1\](?:[\s\S]*?\[\/WIZARD_ACTION_V1\]|[\s\S]*$)/g, ' ') // an app's action card (wizard-ux core/chat-kit.js actionIds, issue 1463)
    .replace(/\[WIZARD_BUTTONS_V1\]\s*([\s\S]*?)\s*\[\/WIZARD_BUTTONS_V1\]/g, '\n') // reply buttons: drawn in the thread, not in the one-line preview (wizard-os issue 974)
    .replace(/\[WIZARD_(?:BUTTONS|TAPS)_V1\](?:[\s\S]*?\[\/WIZARD_(?:BUTTONS|TAPS)_V1\]|[\s\S]*$)/g, ' ') // the owner's taps (the Tapped lines stay); unterminated: to the end
    .replace(/\[WIZARD_CHOICES_V1\](?:[\s\S]*?\[\/WIZARD_CHOICES_V1\]|[\s\S]*$)/g, ' ') // reply buttons (wizard-ux core/chat-kit.js choiceList, issue 650)
    .replace(/^Please use the attached files?\.\s*/, '')
    .replace(/<memory-context>[\s\S]*?<\/memory-context>/g, ' ')
    .replace(/\[(?:Browser dogfooding|System note)[^\]]*\][\s\S]*$/m, ' ')
    // One plain line (wizard-os issue 974; same steps as wizard-ux web/live-seen.js clean): Markdown links and images
    // show their words, a line's heading, quote, bullet and rule marks go, and separate lines join with " · " (a space
    // after a line that already ends a sentence).
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"\n]*")?\)/g, '$1').replace(/<((?:https?|mailto):[^>\s]+)>/g, '$1').replace(/~~/g, '')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*)+/gm, '').replace(/^[ \t]*(?:[-*+•]|\d{1,3}[.)])[ \t]+/gm, '').replace(/^[ \t]*[-*_`~=]+[ \t]*$/gm, '')
    .trim().replace(/([.!?:;,…·]["')\]*_`]*)?[ \t]*\n\s*/g, (_, end) => end ? end + ' ' : ' · ')
    .replace(/[#*_`>]+/g, ' ').replace(/\s+/g, ' ').trim();

  // Provider sign-in expired (Agent Service provider-reconnect.mjs): which connection app fixes it.
  const RECONNECT = { claude: ['wizard-claude', 'Claude'], chatgpt: ['wizard-chatgpt', 'ChatGPT'] };
  function reconnectRow(v) {
    const app = v && typeof v === 'object' && v.kind === 'provider_signed_out' ? RECONNECT[v.provider] : null;
    if (!app || v.app_id !== app[0]) return null;
    return { provider: v.provider, appId: app[0], name: app[1], runId: String(v.run_id || ''), installed: v.installed !== false,
      appStatus: ['connected', 'signed_out', 'expired'].includes(v.app_status) ? v.app_status : 'unknown' };
  }
  // Why the last run failed (Agent Service run-error.mjs; wizard-ux live.js runErrorOf reads `runError`).
  const RUN_ERROR_CODES = new Set(['provider_auth', 'provider_billing', 'provider_quota', 'provider_refusal', 'network', 'unknown']);
  function runErrorRow(v) {
    if (!v || typeof v !== 'object' || !RUN_ERROR_CODES.has(v.code)) return null;
    const one = (x, n) => (typeof x === 'string' ? x : '').replace(/\s+/g, ' ').trim().slice(0, n);
    return { code: v.code, provider: one(v.provider, 60), message: one(v.message, 200) };
  }
  const ATTN = new Set(['needs_you', 'check', 'done', 'fyi']);
  function attentionOf(v) {
    if (!v || typeof v !== 'object' || !ATTN.has(v.state)) return null;
    const ask = String(v.ask || '').replace(/\s+/g, ' ').trim().slice(0, 140); if (!ask) return null;
    // Mark done (wizard-ux issue 2166): the open needs_you items the status line lists, so the shell can tell the only
    // ask from one of several. Ids, titles and asks only; at most 8.
    const items = Array.isArray(v.items) ? v.items.filter(i => i && typeof i === 'object' && (i.state ?? 'needs_you') === 'needs_you' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(String(i.id || ''))).slice(0, 8)
      .map(i => ({ id: i.id, title: String(i.title || '').replace(/\s+/g, ' ').trim().slice(0, 40), ...(i.ask ? { ask: String(i.ask).replace(/\s+/g, ' ').trim().slice(0, 280) } : {}) })) : [];
    // Issue 962 (Answers in Inbox): the agent marked a done / fyi reply as the answer to the owner's own question.
    return { state: v.state, ask, subject: String(v.subject || '').replace(/\s+/g, ' ').trim().slice(0, 40), ...(items.length ? { items } : {}), ...(v.answer === true && (v.state === 'done' || v.state === 'fyi') ? { answer: true } : {}) };
  }
  function followUpOf(v) {
    if (!v || typeof v !== 'object' || v.active !== true || !Number.isSafeInteger(v.count) || v.count < 1) return null;
    const names = Array.isArray(v.names) ? v.names.map(name => String(name).replace(/\s+/g, ' ').trim().slice(0, 160)).filter(Boolean).slice(0, 3) : [];
    const nextRun = optIso(v.nextRun);
    return { active: true, count: v.count, names, ...(nextRun ? { nextRun } : {}) };
  }
  function normalizeFull(item) {
    const id = item.id || item.session_id; if (!id) return null;
    const raw = String(item.status || item.run_status || '');
    const status = ALIASES[raw] || raw || undefined;
    const lastUserAt = optIso(item.wizard_last_user_at ?? item.last_user_at);
    const lastAssistantAt = optIso(item.wizard_last_assistant_at ?? item.last_assistant_at);
    const latest = item.latest_message && typeof item.latest_message === 'object' ? item.latest_message : null;
    const lastUser = item.last_user_message && typeof item.last_user_message === 'object' ? item.last_user_message : null;
    const working = WORKING.has(status) || status === 'waiting_for_approval';
    const latestText = clean(text(latest?.content ?? latest?.text));
    const userText = clean(text(lastUser?.content ?? lastUser?.text) || text(item.wizard_request_preview));
    const preview = working ? (item.wizard_helper_status ? (latestText || clean(text(item.preview)) || userText) : (userText || latestText)) : (latestText || userText || clean(text(item.preview)));
    const latestAt = optIso(latest?.timestamp ?? latest?.created_at);
    const userAt = optIso(lastUser?.timestamp ?? lastUser?.created_at);
    return {
      id, runtime: 'direct', agent_id: item.agent_id || item.agent?.id || (typeof item.agent === 'string' ? item.agent : '') || 'hermes', session_id: id,
      title: String(item.title || item.name || 'Untitled chat'),
      source: item.source || '',
      status,
      // other_chat (wizard-os issue 1514): Hermes holds this reply until another chat's turn finishes.
      queueReason: ['provider_access', 'other_chat'].includes(item.queue_reason) ? item.queue_reason : '',
      safeError: typeof item.wizard_safe_error === 'string' ? item.wizard_safe_error : '',
      // Provider sign-in expired: the connection app that fixes it (provider-reconnect.mjs).
      reconnect: reconnectRow(item.wizard_reconnect),
      runError: runErrorRow(item.wizard_last_run_error),
      archived: !!item.archived, hidden: !!item.hidden,
      messageCount: Number.isSafeInteger(item.message_count) ? item.message_count : undefined,
      lastUserAt, lastAssistantAt,
      updatedAt: lastUserAt ?? iso(item.wizard_started_at ?? item.updated_at ?? item.last_active ?? item.started_at),
      activityAt: optIso(item.wizard_activity_at) || optIso(item.last_active),
      // When the thread was started (Hermes sessions.started_at; never moves): a channel feed keeps its posts in this
      // order, so a new reply never moves a post (wizard-ux issue 1289).
      startedAt: optIso(item.wizard_started_at ?? item.started_at),
      runId: String(item.wizard_run_id || ''),
      // The idempotency key of the newest run Wizard knows for this thread (= the outbox item id for our sends).
      lastRunKey: String(item.wizard_last_run_idempotency_key || ''),
      lastRunStatus: ALIASES[item.wizard_last_run_status] || String(item.wizard_last_run_status || ''),
      preview, previewRole: latest?.role === 'assistant' ? 'assistant' : latest?.role === 'user' ? 'user' : undefined,
      previewAt: latestAt,
      requestAt: userAt || lastUserAt,
      assignedAt: optIso(item.wizard_assigned_at),
      critical: (item.wizard_attention_level || item.attention_level) === 'critical',
      waitingOn: item.wizard_waiting_on === 'helper' ? 'helper' : '',
      helperStatus: item.wizard_helper_status && typeof item.wizard_helper_status === 'object' ? item.wizard_helper_status : null,
      background: ['helper', 'heavy'].includes(item.wizard_background) ? item.wizard_background : '',
      // What the finished thread asks of James (the agent's hidden status line): needs_you / check / done / fyi.
      attention: attentionOf(item.wizard_attention),
      // wizard-ux issue 1808: the newest answer was to the owner's reply that asked for none, and it needs nothing.
      ...(item.wizard_quiet_reply === true ? { quietReply: true } : {}),
      // Issue 1000: the shell's Chat view thread (switch wizard/chat-tab): in no list, no Inbox, no badges.
      ...(item.wizard_chat === true ? { chat: true } : {}),
      // A durable quiet one-shot checker bound to this thread. The prompt never reaches the list.
      followUp: followUpOf(item.wizard_follow_up),
      // Thread titles (Agent Service thread-titles.mjs): every rename with its time, so the thread shows
      // "Renamed from …" right after the reply that renamed it. The list shows only the current title.
      renames: Array.isArray(item.wizard_title_renames) ? item.wizard_title_renames.filter(r => r && typeof r.from === 'string' && isFinite(r.at)).slice(-6).map(r => ({ from: r.from.slice(0, 120), to: String(r.to || '').slice(0, 120), at: Number(r.at), by: r.by === 'you' ? 'you' : 'agent' })) : [],
      // The thread's model route (chat-models.js shows and changes it).
      model: typeof item.model === 'string' ? item.model : '', provider: typeof item.provider === 'string' ? item.provider : '',
      modelLockAt: Number(item.wizard_model_lock_updated_at) || 0,
      // The last thing asked (Retry on a failed thread sends it again: controller.ts retryServerFailedSession).
      request: userText,
      // Agents MVP: the agent this thread is pinned to (server metadata). '' = the main agent.
      agent: typeof item.agent === 'string' ? item.agent : item.agent && typeof item.agent === 'object' && typeof item.agent.id === 'string' ? item.agent.id : '',
      // wizard-ux issue 1927: Hermes' own pinned flag (sessions.pinned), a thread the owner keeps (Topics). Smart inbox
      // reads it as a delivery he set up. Its own name, so the shell's `pinned` (Working's pin order) is untouched.
      ...(item.pinned === true || item.pinned === 1 ? { hermesPinned: true } : {}),
    };
  }

// Chats channels (issue 440, WIZARD_CHANNEL_STORE=1): the row's channel id and its first owner request.
export const FIRST_REQUEST_MAX = 400;
// Channel posts (issue 446, WIZARD_CHANNEL_FIRST_POSTS=1): with `firstPosts`, firstRequest and firstAttachments come
// only from the Service's read of the whole first owner message (`wizard_first_post`: { text, attachments }, or null
// for a thread the agent started). Hermes' 60-character preview is never used for them; an unread row has neither.
// Projects (wizard-ux issue 3349): `recap(agent, item)` says a project chat's newest reply only recaps threads it opened.
/** @param {any} item @param {string} [q] @param {any} [channels] @param {{ firstPosts?: boolean, tags?: boolean, recap?: ((agent: string, item: any) => boolean) | null } | null} [opts] */
export function listRow(item, q = '', channels = null, opts = null) {
  const s = normalizeFull(item);
  if (!s) return null;
  const { request, renames, source, runtime, ...row } = s;
  for (const key of ['safeError','reconnect','runError','critical','waitingOn','helperStatus','background','attention','followUp','quietReply']) if (!row[key]) delete row[key];
  const needle = String(q || '').toLowerCase().trim().split(/\s+/)[0];
  const body = [s.preview, s.request, clean(item.wizard_search_text), s.title].find(t => needle && t.toLowerCase().includes(needle));
  const at = body ? Math.max(0, body.toLowerCase().indexOf(needle)-40) : 0;
  let channelFields = {};
  if (channels) {
    const channel = channels.channelOf(s.agent || s.agent_id || 'hermes', s.id);
    // Hermes' own `preview` is the head of the thread's first user message; the main agent reads the whole one.
    // A main row carries wizard_first_request ('' when it has no visible owner message); routed rows fall back.
    const firstRequest = clean(text(Object.hasOwn(item, 'wizard_first_request') ? item.wizard_first_request : item.preview)).slice(0, FIRST_REQUEST_MAX);
    // Tags (issue 608, on wherever the store is): every channel the chat carries, primary (= `channel`) first.
    const tags = opts?.tags && channels.tagsOf ? channels.tagsOf(s.agent || s.agent_id || 'hermes', s.id) : null;
    channelFields = { ...(channel ? { channel } : {}), ...(tags ? { tags } : {}), ...(firstRequest && !opts?.firstPosts ? { firstRequest } : {}),
      ...(opts?.recap?.(s.agent || s.agent_id || 'hermes', item) ? { recap: true } : {}) };
  }
  const post = opts?.firstPosts ? item.wizard_first_post : null;
  if (post && typeof post === 'object' && typeof post.text === 'string' && Array.isArray(post.attachments)) {
    channelFields = { ...channelFields, firstRequest: post.text.slice(0, FIRST_REQUEST_MAX), firstAttachments: post.attachments };
  }
  // wizard-ux issue 1766: the app a chat started in (Hermes `source`: telegram, slack …). The shell reads it to say a
  // Telegram chat lives in Telegram (WosModels.foreignApp) instead of offering a Retry Hermes always refuses.
  return { ...row, ...(source ? { source } : {}), preview: s.preview.slice(0, 140), listVersion: 1, ...channelFields,
    ...(body ? { searchSnippet: (at ? '…' : '') + body.slice(at, at+140) } : {}) };

}
/** @param {any} payload @param {string | null} [q] @param {any} [channels] @param {{ firstPosts?: boolean, tags?: boolean, recap?: ((agent: string, item: any) => boolean) | null } | null} [opts] */
export function listPayload(payload, q = '', channels = null, opts = null) {
  if (payload.mode === 'body' || payload.mode === 'titles' || payload.fields === 'slim') { const {window_projected,...visible}=payload; return { ...visible, view:'list', list_version:1 }; }
  for (const key of ['data', 'sessions', 'items']) if (Array.isArray(payload[key])) payload[key] = payload[key].map(row => listRow(row, q, channels, opts)).filter(Boolean);
  const { window_projected, ...visible } = payload;
  return { ...visible, view: 'list', list_version: 1 };
}
export { normalizeFull, clean };
