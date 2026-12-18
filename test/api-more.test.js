// The API's newer endpoints: scheduled prompts, organising, context and compact, export and share
// links, limits, sub-agents, chained prompts, live streams and account-wide webhooks. A real server,
// a throwaway ~/.claude and the fake claude CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-apimore-')));
const home = path.join(tmp, 'claude');
process.env.HANDOFF_DATA_DIR = path.join(tmp, 'data');
process.env.HANDOFF_ENV_FILE = path.join(tmp, 'no.env');
process.env.FAKE_CLAUDE_HOME = home;
const { loadConfig } = await import('../src/config.js');
const { createServer } = await import('../src/server.js');
const { hashPassword } = await import('../src/auth.js');

const workA = path.join(tmp, 'work', 'alpha'), workB = path.join(tmp, 'work', 'beta');
const keyOf = dir => dir.replace(/[^A-Za-z0-9]/g, '-');
const fileOf = (dir, id) => path.join(home, 'projects', keyOf(dir), id + '.jsonl');
function transcript(dir, id, lines) {
  fs.mkdirSync(path.join(home, 'projects', keyOf(dir)), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(fileOf(dir, id), lines.map((o, i) => JSON.stringify({ uuid: `${id}-${i}`, timestamp: new Date(2026, 0, 1, 0, i).toISOString(), cwd: dir, sessionId: id, ...o })).join('\n') + '\n');
}
const sA = crypto.randomUUID(), sB = crypto.randomUUID();
transcript(workA, sA, [
  { type: 'user', message: { role: 'user', content: 'Explain the cart' } },
  { type: 'assistant', message: { role: 'assistant', model: 'claude-fake-1', content: [{ type: 'text', text: 'The cart keeps items.' }], usage: { input_tokens: 10, cache_read_input_tokens: 50000, cache_creation_input_tokens: 0, output_tokens: 40 } } }
]);
transcript(workB, sB, [{ type: 'user', message: { role: 'user', content: 'Beta work' } }]);
fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });

const cfg = loadConfig();
Object.assign(cfg, { claudeHome: home, passwordHash: hashPassword('the-test-password-1'), totpEnabled: false, totpSecret: '', api: true, publicHostname: 'claude.example.com', search: false, webhookTestAllowLocal: true, webhookTestRetryMs: 100 });
cfg.notify = { ...(cfg.notify || {}), enabled: false };
const { server, core } = createServer(cfg, { claudePath: path.join(ROOT, 'test', 'fake-claude.js'), log: () => {} });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

let cookie = '';
async function web(method, p, body) {
  const r = await fetch(base + p, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Handoff': '1' }, body: body ? JSON.stringify(body) : undefined });
  if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
  return { status: r.status, body: await r.json().catch(() => null) };
}
async function call(key, method, p, body) {
  const r = await fetch(base + '/api/v1' + p, { method, headers: { Authorization: `Bearer ${key}` }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
await web('POST', '/api/login', { password: 'the-test-password-1' });
const mk = async o => { const r = await web('POST', '/api/keys', { password: 'the-test-password-1', ...o }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.key; };
const FULL = await mk({ name: 'full', rateLimit: 600, scopes: ['read', 'chat', 'approve', 'files', 'git'], modes: ['manual', 'plan', 'acceptEdits', 'auto', 'dontAsk'] });
const ALPHA = await mk({ name: 'alpha only', rateLimit: 600, preset: 'automation', projects: [workA] });
test.after(() => { server.close(); });

// read an SSE stream until `until` returns true for an event (or time runs out)
async function sse(p, key, until, start = () => {}, timeout = 5000) {
  const ac = new AbortController();
  const r = await fetch(base + '/api/v1' + p, { headers: { Authorization: `Bearer ${key}` }, signal: ac.signal });
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = '', got = null, started = false, pendingRead = null;
  const end = Date.now() + timeout;
  try {
    while (Date.now() < end && !got) {
      pendingRead ||= reader.read(); // one read at a time: a timed-out race keeps waiting for the same one
      const { value, done } = await Promise.race([pendingRead, new Promise(res => setTimeout(() => res({ value: null, timedOut: true }), 300))]).then(r => { if (!r.timedOut) pendingRead = null; return r; });
      if (done) break;
      if (value) buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1];
        if (ev === 'ready' && !started) { started = true; await start(); continue; }
        if (ev && data && until(ev, JSON.parse(data))) { got = { event: ev, data: JSON.parse(data) }; break; }
      }
    }
  } finally { ac.abort(); }
  return got;
}

test('scheduled prompts: full keys make, change, run and delete them; other keys only read their projects', async () => {
  const when = { kind: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] };
  assert.equal((await call(ALPHA, 'POST', '/schedules', { prompt: 'run the tests', project: workA, when })).body.error.code, 'full_key_only');
  const r = await call(FULL, 'POST', '/schedules', { prompt: 'run the tests', project: workA, when });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.cwd, workA);
  assert.match(r.body.whenText, /09:00/);
  assert.ok(r.body.nextRun);
  const id = r.body.id;
  const ch = await call(FULL, 'PATCH', `/schedules/${id}`, { enabled: false });
  assert.equal(ch.body.enabled, false);
  assert.equal(ch.body.nextRun, null);
  assert.equal((await call(ALPHA, 'GET', '/schedules')).body.schedules.length, 1, 'in its project');
  const beta = await call(FULL, 'POST', '/schedules', { prompt: 'beta thing', project: workB, when });
  assert.equal((await call(ALPHA, 'GET', '/schedules')).body.schedules.length, 1, "another project's is hidden");
  assert.equal((await call(ALPHA, 'GET', `/schedules/${beta.body.id}`)).status, 404);
  const ran = await call(FULL, 'POST', `/schedules/${id}/run`);
  assert.equal(ran.status, 200, ran.text);
  assert.ok(ran.body.sessionId);
  assert.equal((await call(FULL, 'POST', '/schedules', { prompt: 'x', project: workA, when: { kind: 'nope' } })).status, 400);
  assert.equal((await call(FULL, 'DELETE', `/schedules/${id}`)).status, 200);
  await call(FULL, 'DELETE', `/schedules/${beta.body.id}`);
  assert.equal((await call(FULL, 'GET', '/schedules')).body.schedules.length, 0);
  await call(FULL, 'POST', `/sessions/${ran.body.sessionId}/stop`);
});

test('organising: title, pin, tags and archive show in the session lists', async () => {
  const r = await call(ALPHA, 'PATCH', `/sessions/${sA}`, { title: 'Cart notes', pinned: true, tags: ['Shop', 'cart'] });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body, { id: sA, title: 'Cart notes', pinned: true, tags: ['shop', 'cart'], archived: false });
  const s = (await call(ALPHA, 'GET', '/sessions')).body.sessions.find(x => x.id === sA);
  assert.equal(s.title, 'Cart notes');
  assert.equal(s.pinned, true);
  assert.deepEqual(s.tags, ['shop', 'cart']);
  await call(FULL, 'PATCH', `/sessions/${sB}`, { tags: ['secret-beta'] });
  assert.deepEqual((await call(ALPHA, 'GET', '/tags')).body.tags.map(t => t.tag).sort(), ['cart', 'shop'], "another project's tags aren't counted");
  assert.ok((await call(FULL, 'GET', '/tags')).body.tags.some(t => t.tag === 'secret-beta'));
  assert.equal((await call(ALPHA, 'PATCH', `/sessions/${sB}`, { title: 'x' })).status, 404, 'not its project');
  assert.equal((await call(ALPHA, 'PATCH', `/sessions/${sA}`, {})).status, 400);
});

test('context: how full a chat is, in the session and its activity', async () => {
  const c = (await call(ALPHA, 'GET', `/sessions/${sA}/context`)).body.context;
  assert.equal(c.tokens, 50050);
  assert.equal(c.window, 200000);
  assert.equal(c.percent, 25);
  assert.equal((await call(ALPHA, 'GET', `/sessions/${sA}/activity`)).body.context.percent, 25);
});

test('compact: full keys only, a chat not open elsewhere', async () => {
  const id = crypto.randomUUID();
  transcript(workA, id, [{ type: 'user', message: { role: 'user', content: 'hi' } }, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } }]);
  assert.equal((await call(ALPHA, 'POST', `/sessions/${id}/compact`)).body.error.code, 'full_key_only');
  const r = await call(FULL, 'POST', `/sessions/${id}/compact`, { focus: 'the cart' });
  assert.equal(r.status, 202, r.text);
  await call(FULL, 'POST', `/sessions/${id}/stop`);
});

test('export as Markdown or JSON, and share links made, listed and removed', async () => {
  const md = await call(ALPHA, 'GET', `/sessions/${sA}/export`);
  assert.equal(md.status, 200);
  assert.match(md.text, /^# Cart notes/);
  assert.match(md.text, /The cart keeps items/);
  assert.equal((await call(ALPHA, 'GET', `/sessions/${sA}/export?format=json`)).body.title, 'Cart notes');
  assert.equal((await call(ALPHA, 'POST', `/sessions/${sA}/shares`, { hours: 24 })).body.error.code, 'full_key_only', 'a link outlives the key');
  const s = await call(FULL, 'POST', `/sessions/${sA}/shares`, { hours: 24 });
  assert.equal(s.status, 201, s.text);
  assert.match(s.body.url, /^https:\/\/claude\.example\.com\/share\/[A-Za-z0-9_-]{20,}$/);
  assert.equal((await call(ALPHA, 'GET', `/sessions/${sA}/shares`)).body.shares.length, 1);
  assert.equal((await call(FULL, 'POST', `/sessions/${sA}/shares`, { hours: 5 })).status, 400);
  assert.equal((await call(FULL, 'DELETE', `/shares/${s.body.id}`)).status, 200);
  assert.equal((await call(ALPHA, 'GET', `/sessions/${sA}/shares`)).body.shares.length, 0);
});

test('limits, sub-agents', async () => {
  const l = (await call(ALPHA, 'GET', '/limits')).body;
  assert.ok('windows' in l && 'spending' in l && 'alerts' in l);
  assert.deepEqual((await call(ALPHA, 'GET', `/sessions/${sA}/agents`)).body, { agents: [] });
  assert.equal((await call(ALPHA, 'GET', `/sessions/${sA}/agents/nope`)).status, 404);
});

test('chained prompts: full keys queue steps, reorder, pause and clear them', async () => {
  assert.equal((await call(ALPHA, 'POST', `/sessions/${sA}/queue`, { prompt: 'then this' })).body.error.code, 'full_key_only');
  let q = (await call(FULL, 'POST', `/sessions/${sA}/queue`, { prompt: 'first', paused: true })).body;
  q = (await call(FULL, 'POST', `/sessions/${sA}/queue`, { prompt: 'second' })).body;
  assert.equal(q.paused, true);
  assert.deepEqual(q.steps.map(s => s.text), ['first', 'second']);
  q = (await call(FULL, 'POST', `/sessions/${sA}/queue/${q.steps[1].id}/move`, { by: -1 })).body;
  assert.deepEqual(q.steps.map(s => s.text), ['second', 'first']);
  assert.deepEqual((await call(ALPHA, 'GET', `/sessions/${sA}/queue`)).body.steps.map(s => s.text), ['second', 'first'], 'others can look');
  q = (await call(FULL, 'DELETE', `/sessions/${sA}/queue`)).body;
  assert.deepEqual(q.steps, []);
});

test('following a chat live: new messages in its transcript arrive as they are written', async () => {
  const got = await sse(`/sessions/${sA}/stream`, ALPHA, (ev, d) => ev === 'message' && d.text === 'A new answer', () => {
    setTimeout(() => fs.appendFileSync(fileOf(workA, sA), JSON.stringify({ type: 'assistant', uuid: 'new-1', sessionId: sA, message: { role: 'assistant', content: [{ type: 'text', text: 'A new answer' }] } }) + '\n'), 300);
  });
  assert.ok(got, 'the new message came through');
  assert.equal((await call(ALPHA, 'GET', `/sessions/${sB}/stream`)).status, 404, 'not its project');
});

test('every alert: an event stream, and an account-wide webhook, both limited to the key\'s projects', async () => {
  const received = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { received.push({ headers: req.headers, body: JSON.parse(b) }); res.end('ok'); }); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${hook.address().port}/hook`;
  try {
    assert.equal((await call(ALPHA, 'PUT', '/webhooks', { url, events: ['session.done', 'nope'] })).status, 400);
    const set = await call(ALPHA, 'PUT', '/webhooks', { url, events: ['session.done', 'session.approval'] });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual(set.body.webhook.events, ['session.done', 'session.approval']);
    assert.equal((await call(ALPHA, 'GET', '/webhooks')).body.webhook.url, url);

    const got = await sse('/events', ALPHA, ev => ev === 'session.done', () => {
      core.notifier.event('done', sB, { cwd: workB, title: 'Beta', detail: 'beta finished', force: true }); // not its project: never seen
      setTimeout(() => core.notifier.event('done', sA, { cwd: workA, title: 'Cart notes', detail: 'All done', force: true }), 100);
    });
    assert.ok(got);
    assert.equal(got.data.session.id, sA);
    assert.equal(got.data.detail, 'All done');
    assert.equal(got.data.session.webUrl, `https://claude.example.com/#/s/${sA}`);

    for (let i = 0; i < 40 && !received.length; i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(received.length, 1, "only its own project's alert");
    assert.equal(received[0].body.event, 'session.done');
    assert.equal(received[0].headers['x-handoff-event'], 'session.done');
    assert.match(received[0].headers['x-handoff-signature'], /^t=\d+,v1=[0-9a-f]{64}$/);

    assert.equal((await call(ALPHA, 'POST', '/webhooks/test')).status, 202);
    for (let i = 0; i < 40 && received.length < 2; i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(received[1].body.event, 'ping');
    const del = await call(ALPHA, 'DELETE', '/webhooks');
    assert.equal(del.body?.webhook, null, del.text);
  } finally { hook.close(); }
});

test('a real turn: its approval, the answer and the end arrive on the event stream', async () => {
  const seen = [];
  let approvalId = null;
  const got = await sse('/events', ALPHA, (ev, d) => {
    seen.push(ev);
    if (ev === 'session.approval' && d.approval?.id && !approvalId) {
      approvalId = d.approval.id;
      call(FULL, 'POST', `/approvals/${approvalId}`, { allow: true });
    }
    return ev === 'session.done';
  }, async () => { await call(FULL, 'POST', '/sessions', { prompt: 'write the notes', project: workA, wait: 0 }); }, 15000);
  assert.ok(approvalId, `an approval with its id (saw ${seen.join(', ')})`);
  assert.ok(seen.includes('approval.resolved'));
  assert.ok(got, 'and the end');
  await call(FULL, 'POST', `/sessions/${got.data.session.id}/stop`);
});

test('cancelling a turn Claude never took ends it at once, and the next queued turn goes on', async () => {
  const sid = (await call(FULL, 'POST', '/sessions', { prompt: 'plain: start', project: workA, wait: 30 })).body.sessionId;
  const a = (await call(FULL, 'POST', `/sessions/${sid}/messages`, { prompt: 'deaf: never answered', wait: 0 })).body;
  const b = (await call(FULL, 'POST', `/sessions/${sid}/messages`, { prompt: 'plain: next', wait: 0 })).body;
  assert.equal(b.status, 'queued');
  const t0 = Date.now();
  assert.equal((await call(FULL, 'DELETE', `/turns/${a.id}`)).body.status, 'interrupted');
  assert.ok(Date.now() - t0 < 6000);
  const done = (await call(FULL, 'GET', `/turns/${b.id}?wait=15`)).body;
  const end = done.status === 'done' ? done : (await call(FULL, 'GET', `/turns/${b.id}?wait=15`)).body;
  assert.equal(end.status, 'done');
  assert.equal(end.text, 'echo: plain: next');
  await call(FULL, 'POST', `/sessions/${sid}/stop`);
});

test('limits: reset times are real dates', async () => {
  core.limits.state = { windows: { five_hour: { utilization: 0.4, resetsAt: Date.now() + 3600e3, status: 'allowed' } }, at: Date.now() };
  const l = (await call(FULL, 'GET', '/limits')).body;
  const y = new Date(l.windows.five_hour.resetsAt).getFullYear();
  assert.ok(y >= 2024 && y < 2100, l.windows.five_hour.resetsAt);
  assert.equal(l.windows.five_hour.percent, 40);
});

test('a key\'s settings can be changed: the same key, new permissions, expiry kept', async () => {
  const made = core.keys.create({ name: 'editable', preset: 'automation', rateLimit: 600, expiresDays: 30 });
  const before = core.keys.get(made.record.id);
  assert.equal((await call(made.key, 'POST', '/schedules', { prompt: 'x', project: workA, when: { kind: 'once', at: '2031-01-01T09:00' } })).body.error.code, 'full_key_only');
  const r = core.keys.update(made.record.id, { name: 'editable', preset: 'custom', scopes: ['read', 'chat', 'approve', 'files', 'git'], modes: ['manual', 'plan', 'acceptEdits', 'auto', 'dontAsk'], defaultMode: 'auto', tools: 'all', rateLimit: 600, expiresDays: 'keep' });
  assert.equal(r.full, true);
  assert.equal(r.expiresAt, before.expiresAt, 'expiry kept');
  assert.equal(r.webhookSecret, before.webhookSecret);
  const me = (await call(made.key, 'GET', '/me')).body.key;
  assert.equal(me.full, true, 'the same key, at once');
  assert.throws(() => core.keys.update(made.record.id, { scopes: ['nope'] }), /scopes/);
  assert.equal(core.keys.get(made.record.id).scopes.includes('git'), true, 'a bad change changes nothing');
  assert.equal(core.keys.update('key_000000000000', { name: 'x' }), null);
  core.keys.revoke(made.record.id);
});
