// The rest of what the web app can do, for programs: scheduled prompts, compacting a chat and how full
// its context is, following any chat live and every alert as it happens, account-wide webhooks,
// chained prompts, organising chats, the plan's limits, sub-agents, export and share links.
//
// Who may do what:
//  - reading needs "read" and shows only what the key's projects allow;
//  - scheduled prompts, compacting and chained prompts start Claude with the computer's own settings
//    (not a key's limits), so changing them takes a full-access key (every permission, project, tool
//    and mode);
//  - laptop chats' approvals stay the owner's: they show in events and webhooks for full keys only.
import fsp from 'node:fs/promises';
import { json, sse } from './http-util.js';
import { apiErr } from './api-util.js';
import { followSession } from './session-stream.js';
import { checkWebhook, deliver, sign } from './webhooks.js';
import { PERMISSION_MODES } from './runner.js';

export const ALERTS = ['approval', 'question', 'waiting', 'done', 'error'];
const RETRIES = [5e3, 30e3, 120e3];
// an alert's text without the WhatsApp reply instructions
const cleanDetail = d => String(d || '').replace(/\n\nReply \*yes\*[\s\S]*$/, '').replace(/\nReply with the number[\s\S]*$/, '').replace(/\*/g, '').trim();

export function addMore(api, core) {
  const { store, runner, keys, audit } = core;
  const { route, inScope, sessionFor, findProject, webUrl, iso } = api;
  const full = k => keys.isFull(k);
  const needFull = (k, what, why = "it starts Claude with the computer's own settings") => {
    if (!full(k)) throw apiErr(403, 'full_key_only', `${what} takes a full-access key (every permission, project, tool and mode), because ${why}.`);
  };
  const who = ctx => ({ via: 'api', key: ctx.key.name, keyId: ctx.key.id });
  // the core's errors (plain 400/404/409 with a message) in the API's shape
  const codeFor = s => (s === 404 ? 'not_found' : s === 409 ? 'conflict' : 'invalid_request');
  const run = async fn => { try { return await fn(); } catch (e) { throw e.code ? e : apiErr(e.status || 500, codeFor(e.status), e.message); } };
  const body = req => api.readBody(req);

  // ---------- scheduled prompts ----------
  const schedView = s => ({
    id: s.id, name: s.name, prompt: s.prompt, cwd: s.cwd, when: s.when, whenText: s.whenText, chat: s.chat, sessionId: s.sessionId || null,
    model: s.model || null, effort: s.effort || null, mode: s.mode || null, notify: !!s.notify, enabled: !!s.enabled, running: !!s.running,
    nextRun: iso(s.nextRun), lastRun: s.lastRun || null, history: s.history || [], createdAt: s.created || null
  });
  const schedOf = (ctx, id) => {
    const s = core.schedules.view().find(x => x.id === id);
    if (!s || !inScope(ctx.key, s.cwd)) throw apiErr(404, 'schedule_not_found', 'No such scheduled prompt.');
    return s;
  };
  const saveSchedule = async (ctx, id, b) => {
    needFull(ctx.key, 'Changing scheduled prompts');
    const patch = { ...b };
    if (b.project !== undefined) {
      const p = await findProject(ctx.key, b.project);
      if (!p) throw apiErr(404, 'project_not_found', `No project "${b.project}".`);
      patch.cwd = p.cwd;
    }
    delete patch.project;
    if (patch.mode && !PERMISSION_MODES.includes(patch.mode)) throw apiErr(400, 'invalid_request', `mode: one of ${PERMISSION_MODES.join(', ')}.`);
    const s = await run(() => core.schedules.set(id, patch));
    audit(ctx.ip, id ? 'schedule_change' : 'schedule_new', { ...who(ctx), id: s.id, name: s.name, when: s.whenText });
    return schedView(s);
  };
  route('GET', '/schedules', 'read', (req, res, ctx) => json(res, 200, { schedules: core.schedules.view().filter(s => inScope(ctx.key, s.cwd)).map(schedView) }));
  route('GET', '/schedules/([A-Za-z0-9_-]{1,40})', 'read', (req, res, ctx, m) => json(res, 200, schedView(schedOf(ctx, m[1]))));
  route('POST', '/schedules', 'chat', async (req, res, ctx) => json(res, 201, await saveSchedule(ctx, null, await body(req))));
  for (const method of ['POST', 'PATCH']) {
    route(method, '/schedules/([A-Za-z0-9_-]{1,40})', 'chat', async (req, res, ctx, m) => { schedOf(ctx, m[1]); json(res, 200, await saveSchedule(ctx, m[1], await body(req))); });
  }
  route('DELETE', '/schedules/([A-Za-z0-9_-]{1,40})', 'chat', async (req, res, ctx, m) => {
    needFull(ctx.key, 'Deleting scheduled prompts');
    schedOf(ctx, m[1]);
    await run(() => core.schedules.remove(m[1]));
    audit(ctx.ip, 'schedule_delete', { ...who(ctx), id: m[1] });
    json(res, 200, { ok: true });
  });
  route('POST', '/schedules/([A-Za-z0-9_-]{1,40})/run', 'chat', async (req, res, ctx, m) => {
    needFull(ctx.key, 'Running a scheduled prompt');
    schedOf(ctx, m[1]);
    const r = await run(() => core.schedules.run(m[1]));
    audit(ctx.ip, 'schedule_run', { ...who(ctx), id: m[1], sessionId: r?.sessionId });
    json(res, 200, { ok: !!r?.sessionId, sessionId: r?.sessionId || null, webUrl: webUrl(r?.sessionId) });
  });

  // ---------- context: how full it is, and compacting ----------
  const contextOf = async id => {
    const a = await core.activity.of(id);
    if (!a?.context) return null;
    const w = core.contextWindows.of(a.context.model, a.context.tokens);
    return { tokens: a.context.tokens, window: w.window, percent: w.pct, windowKnown: w.known, model: a.context.model || null, at: iso(a.context.ts), compactedAt: iso(a.context.compactedAt), tokensBeforeCompact: a.context.before ?? null };
  };
  api.contextOf = contextOf;
  route('GET', '/sessions/([0-9a-f-]{36})/context', 'read', async (req, res, ctx, m) => {
    await sessionFor(ctx.key, m[1]);
    json(res, 200, { context: await contextOf(m[1]) });
  });
  route('POST', '/sessions/([0-9a-f-]{36})/compact', 'chat', async (req, res, ctx, m) => {
    needFull(ctx.key, 'Compacting a chat');
    const s = await sessionFor(ctx.key, m[1]);
    if (!s.run && s.info?.live) throw apiErr(409, 'laptop_session', "That chat is open on the computer: type /compact there. Claude Code doesn't take slash commands sent from outside.");
    if (s.run && !runner.isIdle(s.run)) throw apiErr(409, 'session_busy', 'Claude is working: compact when it has finished.');
    const b = await body(req);
    const focus = String(b.focus || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
    const r = await run(() => runner.send({ sessionId: m[1], cwd: s.run?.cwd || s.cwd, text: focus ? `/compact ${focus}` : '/compact', mode: s.run?.mode }));
    audit(ctx.ip, 'compact', { ...who(ctx), sessionId: m[1] });
    json(res, 202, { ok: true, sessionId: r.sessionId, webUrl: webUrl(r.sessionId) });
  });

  // ---------- following a chat live, and every alert ----------
  const sseStart = res => { sse(res); res.write('event: ready\ndata: {}\n\n'); return setInterval(() => res.write('event: ping\ndata: {}\n\n'), 15e3); };
  route('GET', '/sessions/([0-9a-f-]{36})/stream', 'read', async (req, res, ctx, m) => {
    await sessionFor(ctx.key, m[1]);
    // where to start: what's new from this moment (fixed now, so nothing written while connecting is missed)
    let from = ctx.url.searchParams.has('from') ? Number(ctx.url.searchParams.get('from')) : NaN;
    if (!Number.isFinite(from)) { const f = await store.sessionFile(m[1]).catch(() => null); if (f) from = (await fsp.stat(f).catch(() => null))?.size ?? NaN; }
    const hb = sseStart(res);
    const stop = followSession(core, m[1], from, e => res.write(`event: message\ndata: ${JSON.stringify(e)}\n\n`));
    req.on('close', () => { stop(); clearInterval(hb); });
  });

  // an alert as programs see it, or null if this key may not see it
  const sessionOf = async id => { try { return await store.sessionInfo(id); } catch { return null; } };
  const alertFor = async (k, a) => {
    if (!ALERTS.includes(a.kind)) return null;
    const pending = a.kind === 'approval' && a.permission?.id ? runner.permissions.get(a.permission.id)?.public : null;
    if (pending?.where === 'laptop' && !full(k)) return null;
    const info = a.cwd ? null : await sessionOf(a.sessionId);
    const cwd = a.cwd || info?.cwd || pending?.cwd || '';
    if (!inScope(k, cwd)) return null;
    return {
      event: `session.${a.kind}`, at: iso(a.at),
      session: { id: a.sessionId, title: a.title || info?.title || null, cwd: cwd || null, webUrl: webUrl(a.sessionId) },
      detail: cleanDetail(a.detail) || null,
      approval: pending ? { id: pending.id, tool: pending.tool, input: pending.input, laptop: pending.where === 'laptop' } : null
    };
  };
  route('GET', '/events', 'read', (req, res, ctx) => {
    const only = new Set(String(ctx.url.searchParams.get('events') || '').split(',').map(s => s.trim().replace(/^session\./, '')).filter(Boolean));
    const hb = sseStart(res);
    const shown = new Set(); // approvals this stream showed: only their answers are told
    const onAlert = async a => {
      if (only.size && !only.has(a.kind)) return;
      const v = await alertFor(ctx.key, a);
      if (v?.approval) shown.add(v.approval.id);
      if (v && !res.writableEnded) res.write(`event: ${v.event}\ndata: ${JSON.stringify(v)}\n\n`);
    };
    const onResolved = p => {
      if (!shown.delete(p.id)) return;
      if (!res.writableEnded) res.write(`event: approval.resolved\ndata: ${JSON.stringify({ id: p.id, allow: !!p.allow, handedBack: !!p.released, sessionId: p.sessionId })}\n\n`);
    };
    core.events.on('alert', onAlert);
    runner.on('permission_resolved', onResolved);
    req.on('close', () => { clearInterval(hb); core.events.off('alert', onAlert); runner.off('permission_resolved', onResolved); });
  });

  // ---------- account-wide webhooks ----------
  // One address per key: every alert in the key's projects is POSTed there, signed like turn webhooks.
  const hookView = k => (k.eventHook ? { url: k.eventHook.url, events: k.eventHook.events.map(e => `session.${e}`), createdAt: iso(k.eventHook.createdAt) } : null);
  route('GET', '/webhooks', 'read', (req, res, ctx) => json(res, 200, { webhook: hookView(ctx.key), events: ALERTS.map(e => `session.${e}`) }));
  route('PUT', '/webhooks', 'read', async (req, res, ctx) => {
    const b = await body(req);
    const url = api.checkWebhook(b.url);
    if (!url) throw apiErr(400, 'invalid_webhook', '"url" is needed: a full https:// address.');
    const events = b.events == null ? ALERTS : (Array.isArray(b.events) ? b.events : [b.events]).map(e => String(e).replace(/^session\./, ''));
    const bad = events.filter(e => !ALERTS.includes(e));
    if (bad.length || !events.length) throw apiErr(400, 'invalid_request', `events: any of ${ALERTS.map(e => `session.${e}`).join(', ')}.`);
    keys.setEventHook(ctx.key.id, { url, events: [...new Set(events)], createdAt: Date.now() });
    audit(ctx.ip, 'api_webhook_set', { ...who(ctx), url });
    json(res, 200, { webhook: hookView(keys.get(ctx.key.id)) });
  });
  route('DELETE', '/webhooks', 'read', (req, res, ctx) => {
    keys.setEventHook(ctx.key.id, null);
    audit(ctx.ip, 'api_webhook_set', { ...who(ctx), url: null });
    json(res, 200, { webhook: null });
  });
  const post = (k, payload, event) => {
    const hook = k.eventHook;
    const text = JSON.stringify(payload);
    const id = `${event}.${Date.now().toString(36)}`;
    const attempt = async n => {
      let outcome;
      try {
        const status = await deliver(hook.url, text, { 'X-Handoff-Event': event, 'X-Handoff-Signature': sign(k.webhookSecret, text), 'X-Handoff-Delivery': `${id}.${n}` }, { allowLocal: !!core.cfg.webhookTestAllowLocal });
        outcome = status >= 200 && status < 300 ? null : `answered ${status}`;
      } catch (e) { outcome = e.message; }
      audit('api', 'api_webhook', { via: 'api', key: k.name, keyId: k.id, event, try: n + 1, error: outcome || undefined });
      if (outcome && n < RETRIES.length) { const t = setTimeout(() => attempt(n + 1), core.cfg.webhookTestRetryMs ?? RETRIES[n]); t.unref?.(); }
    };
    attempt(0);
  };
  route('POST', '/webhooks/test', 'read', (req, res, ctx) => {
    if (!ctx.key.eventHook) throw apiErr(404, 'no_webhook', 'Set a webhook first: PUT /webhooks.');
    post(ctx.key, { event: 'ping', sentAt: new Date().toISOString(), key: ctx.key.name }, 'ping');
    json(res, 202, { sent: true });
  });
  core.events.on('alert', async a => {
    for (const k of keys.list?.() || []) {
      if (!k.eventHook?.events?.includes(a.kind) || k.expired) continue;
      const v = await alertFor(k, a).catch(() => null);
      if (v) post(k, { ...v, sentAt: new Date().toISOString() }, v.event);
    }
  });

  // ---------- chained prompts ("then do this") ----------
  const queueView = (id, v) => ({ sessionId: id, paused: !!v.paused, note: v.note || null, steps: v.steps.map(s => ({ id: s.id, text: s.text, addedAt: iso(s.added) })) });
  route('GET', '/sessions/([0-9a-f-]{36})/queue', 'read', async (req, res, ctx, m) => { await sessionFor(ctx.key, m[1]); json(res, 200, queueView(m[1], core.queue.view(m[1]))); });
  const queueWrite = async (ctx, id) => { needFull(ctx.key, 'Changing chained prompts'); await sessionFor(ctx.key, id); };
  route('POST', '/sessions/([0-9a-f-]{36})/queue', 'chat', async (req, res, ctx, m) => {
    await queueWrite(ctx, m[1]);
    const b = await body(req);
    const text = b.prompt ?? b.text;
    if (b.mode && !ctx.key.modes.includes(b.mode)) throw apiErr(403, 'mode_not_allowed', `This key may use these modes: ${ctx.key.modes.join(', ')}.`);
    let v = await run(() => core.queue.add(m[1], text, { model: b.model, effort: b.effort, mode: b.mode }));
    if (b.paused === true) v = core.queue.pause(m[1], true); // before an idle chat is sent the step (that waits a tick)
    audit(ctx.ip, 'queue_add', { ...who(ctx), sessionId: m[1], steps: v.steps.length, text: String(text || '').slice(0, 200) });
    json(res, 200, queueView(m[1], v));
  });
  route('DELETE', '/sessions/([0-9a-f-]{36})/queue', 'chat', async (req, res, ctx, m) => { await queueWrite(ctx, m[1]); audit(ctx.ip, 'queue_clear', { ...who(ctx), sessionId: m[1] }); json(res, 200, queueView(m[1], core.queue.clear(m[1]))); });
  route('DELETE', '/sessions/([0-9a-f-]{36})/queue/([0-9a-f]{12})', 'chat', async (req, res, ctx, m) => { await queueWrite(ctx, m[1]); json(res, 200, queueView(m[1], await run(() => core.queue.remove(m[1], m[2])))); });
  route('POST', '/sessions/([0-9a-f-]{36})/queue/([0-9a-f]{12})/move', 'chat', async (req, res, ctx, m) => { await queueWrite(ctx, m[1]); const b = await body(req); json(res, 200, queueView(m[1], await run(() => core.queue.move(m[1], m[2], Number(b.by) || 0)))); });
  route('POST', '/sessions/([0-9a-f-]{36})/queue/pause', 'chat', async (req, res, ctx, m) => { await queueWrite(ctx, m[1]); const b = await body(req); json(res, 200, queueView(m[1], core.queue.pause(m[1], b.paused !== false))); });

  // ---------- organising: title, pin, tags, archive ----------
  route('PATCH', '/sessions/([0-9a-f-]{36})', 'chat', async (req, res, ctx, m) => {
    await sessionFor(ctx.key, m[1]);
    const b = await body(req);
    const patch = Object.fromEntries(['title', 'pinned', 'tags', 'archived'].filter(k => k in b).map(k => [k, b[k]]));
    if (!Object.keys(patch).length) throw apiErr(400, 'invalid_request', 'Send any of: title, pinned, tags, archived.');
    const r = await run(() => core.meta.set(m[1], patch));
    audit(ctx.ip, 'session_meta', { ...who(ctx), sessionId: m[1], ...patch });
    json(res, 200, { id: m[1], title: r.title || null, pinned: !!r.pinned, tags: r.tags || [], archived: !!r.archived });
  });
  // tags in use, counted over the chats this key can see
  route('GET', '/tags', 'read', async (req, res, ctx) => {
    if (!ctx.key.projects) return json(res, 200, { tags: core.meta.tags() });
    const count = new Map();
    for (const [id, m] of Object.entries(core.meta.all())) {
      if (!m.tags?.length) continue;
      const info = await sessionOf(id);
      if (!info || !inScope(ctx.key, info.cwd)) continue;
      for (const t of m.tags) count.set(t, (count.get(t) || 0) + 1);
    }
    json(res, 200, { tags: [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tag, n]) => ({ tag, n })) });
  });

  // ---------- the plan's limits and the spending cap ----------
  route('GET', '/limits', 'read', (req, res) => {
    const l = core.limits.view(), g = core.guard.view();
    const windows = Object.fromEntries(Object.entries(l.windows || {}).map(([name, w]) => [name, { percent: typeof w.utilization === 'number' ? Math.round(w.utilization * 100) : null, status: w.status || null, resetsAt: w.resetsAt ? iso(w.resetsAt) : null }]));
    json(res, 200, {
      checkedAt: iso(l.at), status: l.status, windows,
      alerts: { on: !!g.limitAlerts, atPercent: g.level },
      spending: { capUsd: g.capUsd ?? null, todayUsd: g.today, paused: !!g.paused }
    });
  });

  // ---------- sub-agents ----------
  route('GET', '/sessions/([0-9a-f-]{36})/agents', 'read', async (req, res, ctx, m) => { await sessionFor(ctx.key, m[1]); json(res, 200, { agents: (await store.subagents(m[1])) || [] }); });
  route('GET', '/sessions/([0-9a-f-]{36})/agents/([A-Za-z0-9_-]{1,64})', 'read', async (req, res, ctx, m) => {
    await sessionFor(ctx.key, m[1]);
    const t = await store.readSubagent(m[1], m[2]);
    if (!t) throw apiErr(404, 'agent_not_found', 'No such sub-agent run in this chat.');
    json(res, 200, t);
  });

  // ---------- export and read-only share links ----------
  route('GET', '/sessions/([0-9a-f-]{36})/export', 'read', async (req, res, ctx, m) => {
    await sessionFor(ctx.key, m[1]);
    const c = await run(() => core.chatMarkdown(m[1], ctx.url.searchParams.get('tools') === 'true' || ctx.url.searchParams.get('tools') === '1'));
    audit(ctx.ip, 'session_export', { ...who(ctx), sessionId: m[1] });
    if (ctx.url.searchParams.get('format') === 'json') return json(res, 200, c);
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    res.end(c.markdown);
  });
  const shareView = (r, url) => ({ id: r.id, sessionId: r.sessionId, tools: !!r.tools, createdAt: iso(r.created), expiresAt: iso(r.expires), views: r.views || 0, ...(url ? { url } : {}) });
  route('GET', '/sessions/([0-9a-f-]{36})/shares', 'read', async (req, res, ctx, m) => { await sessionFor(ctx.key, m[1]); json(res, 200, { shares: core.shares.of(m[1]).map(r => shareView(r)) }); });
  // a link works for anyone who has it, and outlives the key: full-access keys only
  route('POST', '/sessions/([0-9a-f-]{36})/shares', 'chat', async (req, res, ctx, m) => {
    needFull(ctx.key, 'Making a share link', 'anyone with the link can read the chat, even after the key is revoked');
    await sessionFor(ctx.key, m[1]);
    if (!core.cfg.web || !core.cfg.publicHostname) throw apiErr(404, 'shares_off', 'Share links need the web app on your own hostname.');
    const b = await body(req);
    const { token, record } = await run(() => core.shares.create(m[1], { hours: b.hours ?? 24, tools: !!b.tools }));
    audit(ctx.ip, 'share_create', { ...who(ctx), sessionId: m[1], shareId: record.id, hours: b.hours ?? 24 });
    json(res, 201, shareView(record, `https://${core.cfg.publicHostname}/share/${token}`));
  });
  route('DELETE', '/shares/([A-Za-z0-9_-]{1,40})', 'chat', async (req, res, ctx, m) => {
    needFull(ctx.key, 'Removing a share link', 'share links belong to the owner');
    const r = core.shares.of().find(x => x.id === m[1]);
    if (!r) throw apiErr(404, 'share_not_found', 'No such share link.');
    await sessionFor(ctx.key, r.sessionId);
    core.shares.revoke(m[1]);
    audit(ctx.ip, 'share_revoke', { ...who(ctx), shareId: m[1] });
    json(res, 200, { ok: true });
  });
}
