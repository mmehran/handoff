// End-to-end test: real HTTP server + fake claude CLI, against a throwaway ~/.claude in a temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-test-')));
const home = path.join(tmp, 'claude-home');
const work = path.join(tmp, 'work');
fs.mkdirSync(work, { recursive: true });
process.env.HANDOFF_DATA_DIR = path.join(tmp, 'data');
process.env.HANDOFF_ENV_FILE = path.join(tmp, 'no-such.env'); // never read a developer's real .env
process.env.FAKE_CLAUDE_HOME = home;

const { loadConfig } = await import('../src/config.js');
const { createServer } = await import('../src/server.js');
const { hashPassword, base32Encode, totpAt, _resetTotpReplay } = await import('../src/auth.js');

// a pre-existing "desktop" session that is currently live
const desktopId = crypto.randomUUID();
const projKey = work.replace(/[^A-Za-z0-9]/g, '-');
fs.mkdirSync(path.join(home, 'projects', projKey, desktopId), { recursive: true });
const desktopFile = path.join(home, 'projects', projKey, desktopId + '.jsonl');
fs.writeFileSync(desktopFile, [
  { type: 'user', uuid: 'u1', cwd: work, sessionId: desktopId, message: { role: 'user', content: 'hello from desktop <system-reminder>hidden</system-reminder>' } },
  { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file.txt' }] } },
  { type: 'assistant', uuid: 'a2', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'subagent noise' }] } }
].map(o => JSON.stringify(o)).join('\n') + '\n');
fs.writeFileSync(path.join(home, 'projects', projKey, desktopId, 'custom-title.json'), JSON.stringify({ customTitle: 'Desktop task' }));
fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
// fake messaging inbox of the "desktop" process (same protocol as Claude Code's)
const peerToken = crypto.randomBytes(16).toString('hex');
const inboxPath = process.platform === 'win32' ? String.raw`\\.\pipe\handoff-test-` + crypto.randomUUID() : path.join(tmp, 'inbox.sock');
const inboxLines = [];
const inbox = net.createServer(c => {
  let buf = '';
  c.on('data', d => { buf += d; });
  c.on('end', () => inboxLines.push(...buf.split('\n').filter(Boolean).map(l => JSON.parse(l))));
});
await new Promise(r => inbox.listen(inboxPath, r));
fs.writeFileSync(path.join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: desktopId, cwd: work, status: 'idle', entrypoint: 'claude-desktop', name: 'Desktop task', messagingSocketPath: inboxPath }));
fs.writeFileSync(path.join(home, 'sessions', `${process.pid}.${'ab'.repeat(32)}.key`), JSON.stringify({ peerToken }));
const desktopHash = () => crypto.createHash('sha256').update(fs.readFileSync(desktopFile)).digest('hex');
const originalHash = desktopHash();

const cfg = loadConfig();
cfg.claudeHome = home;
cfg.passwordHash = hashPassword('test-password-123');
const secret = base32Encode(crypto.randomBytes(20));
cfg.totpSecret = secret; cfg.totpEnabled = true;
const stub = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude.js');
const { server, runner } = createServer(cfg, { claudePath: stub, log: () => {} });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
let cookie = '';

async function req(method, url, body, headers = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), 'X-Handoff': '1', Cookie: cookie, ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}

// Minimal SSE reader collecting events until predicate matches.
function sseWait(url, pred, timeout = 10000) {
  const ac = new AbortController();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ac.abort(); reject(new Error('sse timeout ' + url)); }, timeout);
    fetch(base + url, { headers: { Cookie: cookie }, signal: ac.signal }).then(async res => {
      const dec = new TextDecoder(); let buf = '';
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /event: (.*)/.exec(block)?.[1]; const data = /data: (.*)/.exec(block)?.[1];
          if (ev && data && pred(ev, JSON.parse(data))) { clearTimeout(timer); ac.abort(); resolve(JSON.parse(data)); return; }
        }
      }
    }).catch(e => { if (e.name !== 'AbortError') reject(e); });
  });
}

test.after(() => { inbox.close(); runner.shutdown(); server.close(); server.closeAllConnections?.(); });

test('static page has strict security headers; API requires auth', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal((await req('GET', '/api/projects')).status, 401);
  assert.equal((await fetch(base + '/..%2f..%2fpackage.json')).status !== 200, true);
});

test('login: wrong password/2FA rejected, CSRF guarded, correct login sets cookie', async () => {
  assert.equal((await req('POST', '/api/login', { password: 'nope', code: '000000' })).status, 401);
  assert.equal((await req('POST', '/api/login', { password: 'test-password-123', code: '000000' })).status, 401);
  assert.equal((await req('POST', '/api/login', { password: 'x' }, { 'X-Handoff': '' })).status, 403);
  assert.equal((await req('POST', '/api/login', { password: 'x' }, { Origin: 'https://evil.example' })).status, 403);
  _resetTotpReplay();
  const r = await req('POST', '/api/login', { password: 'test-password-123', code: totpAt(secret, Math.floor(Date.now() / 30000)) });
  assert.equal(r.status, 200);
  const sc = r.headers.get('set-cookie');
  assert.match(sc, /HttpOnly/); assert.match(sc, /Secure/); assert.match(sc, /SameSite=Strict/);
  cookie = sc.split(';')[0];
  assert.equal((await req('GET', '/api/me')).status, 200);
});

test('browse projects, sessions, transcript, live sessions (no secrets leaked)', async () => {
  const p = await req('GET', '/api/projects');
  assert.equal(p.json.length, 1);
  assert.equal(p.json[0].cwd, work);
  assert.equal(p.json[0].live, 1);
  const s = await req('GET', `/api/projects/${encodeURIComponent(projKey)}/sessions`);
  assert.equal(s.json[0].title, 'Desktop task');
  assert.equal((await req('GET', '/api/projects/..%2F..%2Fetc/sessions')).status, 404);
  const t = await req('GET', `/api/sessions/${desktopId}/transcript`);
  const kinds = t.json.events.map(e => e.kind);
  assert.deepEqual(kinds, ['user', 'assistant', 'tool_use', 'tool_result']);
  assert.equal(t.json.events[0].text, 'hello from desktop');
  const live = await req('GET', '/api/live');
  assert.equal(live.json.live[0].sessionId, desktopId);
  assert.ok(!JSON.stringify(live.json).includes(peerToken));
  assert.ok(!JSON.stringify(live.json).includes('pipe'));
});

let forkId;
test('a session open on the laptop gets the message live via its inbox; fork leaves the original untouched', async () => {
  const r0 = await req('POST', `/api/sessions/${desktopId}/message`, { text: 'live from phone' });
  assert.equal(r0.status, 200, JSON.stringify(r0.json));
  assert.equal(r0.json.delivered, 'live');
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(inboxLines, [{ type: 'auth', token: peerToken }, { type: 'user', message: { role: 'user', content: 'live from phone' } }]);
  const perm = sseWait('/api/events', ev => ev === 'permission');
  const r = await req('POST', `/api/sessions/${desktopId}/message`, { text: 'from phone', mode: 'default', fork: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  forkId = r.json.sessionId;
  assert.notEqual(forkId, desktopId, 'must fork, not resume in place');
  const p = await perm;
  assert.equal(p.tool, 'Write');
  const tail = sseWait(`/api/sessions/${forkId}/stream?from=0`, (ev, d) => ev === 'msg' && d.kind === 'assistant' && d.text.includes('allowed'));
  assert.equal((await req('POST', `/api/permissions/${p.id}`, { allow: true })).status, 200);
  const msg = await tail;
  assert.match(msg.text, /echo: \*\*from phone\*\* \(allowed\)/);
  assert.equal(desktopHash(), originalHash, 'desktop transcript must be untouched');
});

test('a session not running anywhere is resumed in place (same id)', async () => {
  fs.rmSync(path.join(home, 'sessions', `${process.pid}.json`)); // desktop closed it
  await req('POST', `/api/sessions/${forkId}/stop`);
  await new Promise(r => setTimeout(r, 300));
  const perm = sseWait('/api/events', ev => ev === 'permission');
  const r = await req('POST', `/api/sessions/${desktopId}/message`, { text: 'resume me' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.sessionId, desktopId);
  const p = await perm;
  await req('POST', `/api/permissions/${p.id}`, { allow: true });
  await new Promise(r => setTimeout(r, 300));
  assert.match(fs.readFileSync(desktopFile, 'utf8'), /resume me/);
  forkId = desktopId;
});

test('follow-up reuses the running process; deny is relayed', async () => {
  const perm = sseWait('/api/events', ev => ev === 'permission');
  const r = await req('POST', `/api/sessions/${forkId}/message`, { text: 'second', mode: 'default' });
  assert.equal(r.json.sessionId, forkId);
  const p = await perm;
  const tail = sseWait(`/api/sessions/${forkId}/stream?from=0`, (ev, d) => ev === 'msg' && d.kind === 'assistant' && d.text.includes('denied'));
  await req('POST', `/api/permissions/${p.id}`, { allow: false, message: 'no' });
  await tail;
});

test('new session in a folder; validation of inputs', async () => {
  assert.equal((await req('POST', '/api/sessions/new', { cwd: path.join(tmp, 'nope'), text: 'x' })).status, 400);
  assert.equal((await req('POST', '/api/sessions/new', { cwd: work, text: 'x', mode: 'bypassPermissions' })).status, 403);
  assert.equal((await req('POST', '/api/sessions/new', { cwd: work, text: 'x', model: 'a b; rm' })).status, 400);
  const perm = sseWait('/api/events', ev => ev === 'permission');
  const r = await req('POST', '/api/sessions/new', { cwd: work, text: 'brand new' });
  assert.equal(r.status, 200);
  const p = await perm;
  await req('POST', `/api/permissions/${p.id}`, { allow: true });
  assert.ok(fs.existsSync(path.join(home, 'projects', projKey, r.json.sessionId + '.jsonl')));
  assert.equal((await req('POST', `/api/sessions/${r.json.sessionId}/stop`)).json.ok, true);
});

test('options list models/efforts/modes; effort and mode are validated', async () => {
  const o = await req('GET', '/api/options');
  assert.equal(o.status, 200);
  assert.ok(o.json.models.length > 0);
  assert.deepEqual(o.json.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.ok(o.json.modes.includes('auto') && o.json.modes.includes('manual'));
  assert.equal(o.json.defaultMode, 'manual');
  assert.equal((await req('POST', '/api/sessions/new', { cwd: work, text: 'x', effort: 'turbo' })).status, 400);
  assert.equal((await req('POST', '/api/sessions/new', { cwd: work, text: 'x', mode: 'yolo' })).status, 400);
  const since = await req('GET', `/api/sessions/${desktopId}/since?from=0`);
  assert.ok(since.json.events.length > 0 && since.json.end > 0);
});

test('logout invalidates the cookie', async () => {
  await req('POST', '/api/logout');
  assert.equal((await req('GET', '/api/me')).status, 401);
});

// ---- AskUserQuestion: visible in the UI data, answerable from the phone ----
const askId = crypto.randomUUID();                       // its own session, independent of the tests above
const askFile = path.join(home, 'projects', projKey, askId + '.jsonl');
const askPid = process.pid;

test('sign in again (the logout test above cleared the cookie)', async () => {
  _resetTotpReplay();
  const r = await req('POST', '/api/login', { password: 'test-password-123', code: totpAt(secret, Math.floor(Date.now() / 30000)) });
  assert.equal(r.status, 200);
  cookie = r.headers.get('set-cookie').split(';')[0];
});

test('a pending question is reported, rendered and answerable; the answer ends the laptop\'s wait ("now")', async () => {
  fs.writeFileSync(askFile, [
    { type: 'user', uuid: 'au', timestamp: new Date().toISOString(), cwd: work, message: { role: 'user', content: 'plan the phone setup' } },
    { type: 'assistant', uuid: 'aq', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: { questions: [
      { header: 'Call voice', question: 'Which do you allow?', multiSelect: false, options: [
        { label: 'Root the gateway', description: 'root phone A' }, { label: 'Helper device', description: 'raspberry pi' }] },
      { header: 'OTP apps', question: 'How to handle them?', options: [
        { label: 'Keep on gateway', description: 'stay on A' }, { label: 'Classify first', description: 'probe them' }] }
    ] } }] } }
  ].map(o => JSON.stringify(o) + '\n').join(''));
  fs.writeFileSync(path.join(home, 'sessions', `${askPid}.json`), JSON.stringify({
    pid: askPid, sessionId: askId, cwd: work, status: 'waiting', entrypoint: 'claude-desktop',
    name: 'Phone setup', messagingSocketPath: inboxPath }));

  // the session page and the live list both surface it, with options numbered 1..4
  const info = await req('GET', `/api/sessions/${askId}`);
  assert.equal(info.json.question.toolUseId, 'toolu_q');
  assert.deepEqual(info.json.question.questions.flatMap(q => q.options.map(o => o.n)), [1, 2, 3, 4]);
  assert.equal(info.json.question.questions[1].options[1].label, 'Classify first');
  const live = await req('GET', '/api/live');
  assert.equal(live.json.live.find(l => l.sessionId === askId).question.toolUseId, 'toolu_q');

  // the transcript renders it as a question card rather than a raw tool call
  const t = await req('GET', `/api/sessions/${askId}/transcript`);
  const card = t.json.events.filter(e => e.kind === 'question').pop();
  assert.equal(card.id, 'toolu_q');
  assert.equal(card.questions[0].options[0].label, 'Root the gateway');

  // answering picks one option per question and delivers it into the live session
  inboxLines.length = 0;
  const a = await req('POST', `/api/sessions/${askId}/answer`, { picks: [1, 4] });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.deepEqual(a.json.answered, ['Call voice: Root the gateway', 'OTP apps: Classify first']);
  assert.equal(a.json.delivered, 'live');
  assert.equal(a.json.queuedBehindPicker, false);
  await new Promise(r => setTimeout(r, 300));
  const line = inboxLines.find(l => l.type === 'user');
  assert.equal(line.priority, 'now', 'ends the turn waiting on the picker, so Claude takes the answer next');
  assert.match(line.message.content, /Root the gateway/);
  assert.match(line.message.content, /Classify first/);

  // the popup's form: one answer per question, an option and/or typed text
  inboxLines.length = 0;
  const b = await req('POST', `/api/sessions/${askId}/answer`, { perQuestion: [{ picks: [2] }, { picks: [], text: 'Ask me later' }] });
  assert.equal(b.status, 200, JSON.stringify(b.json));
  assert.deepEqual(b.json.answered, ['Call voice: Helper device', 'OTP apps: Ask me later']);

  assert.equal((await req('POST', `/api/sessions/${askId}/answer`, { picks: [] })).status, 400);
  assert.equal((await req('POST', `/api/sessions/${askId}/answer`, { perQuestion: [{ picks: [] }, { text: ' ' }] })).status, 400);
});

test('answering a question that is already answered is rejected', async () => {
  fs.appendFileSync(askFile, JSON.stringify({ type: 'user', uuid: 'qr1', timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'Your questions have been answered.' }] } }) + '\n');
  const info = await req('GET', `/api/sessions/${askId}`);
  assert.equal(info.json.question, null);
  const a = await req('POST', `/api/sessions/${askId}/answer`, { picks: [1] });
  assert.equal(a.status, 409);
});

// ---- "Remember me" ----
test('"Remember me" sets a lasting cookie; a normal sign-in ends with the browser session', async () => {
  const opts = await req('GET', '/api/login-options');
  assert.deepEqual(opts.json, { rememberDays: 30 });
  _resetTotpReplay();
  const normal = await req('POST', '/api/login', { password: 'test-password-123', code: totpAt(secret, Math.floor(Date.now() / 30000)) });
  assert.equal(normal.status, 200);
  assert.doesNotMatch(normal.headers.get('set-cookie'), /Max-Age/);
  const kept = await req('POST', '/api/login', { password: 'test-password-123', code: totpAt(secret, Math.floor(Date.now() / 30000) + 1), remember: true });
  assert.equal(kept.status, 200);
  assert.match(kept.headers.get('set-cookie'), /Max-Age=2592000/);
  cookie = kept.headers.get('set-cookie').split(';')[0];
  assert.equal((await req('GET', '/api/me')).status, 200);

  const { SessionStore } = await import('../src/auth.js');
  const expired = (s, now, c = cfg) => SessionStore.prototype.expired.call({ cfg: c }, s, now);
  const day = 86400e3, t0 = Date.now();
  // a remembered login survives two idle weeks, but not 30 days; a normal one ends after a day idle
  assert.equal(expired({ created: t0, lastSeen: t0, remember: true }, t0 + 14 * day), false);
  assert.equal(expired({ created: t0, lastSeen: t0, remember: true }, t0 + 31 * day), true);
  assert.equal(expired({ created: t0, lastSeen: t0 }, t0 + 2 * day), true);
  // turning the option off (0 days) puts remembered logins back on the normal limits
  assert.equal(expired({ created: t0, lastSeen: t0, remember: true }, t0 + 2 * day, { ...cfg, rememberDays: 0 }), true);
});

// ---- Files tab ----
test('the file browser is off unless HANDOFF_FILE_BROWSER is on', async () => {
  assert.equal((await req('GET', '/api/me')).json.files, false);
  const r = await req('GET', `/api/sessions/${desktopId}/files`);
  assert.equal(r.status, 404);
  assert.match(r.json.error, /turned off/);
});

test('with it on: list the session folder, read text, stream images with a sandbox, refuse escapes', async () => {
  cfg.fileBrowser = true;
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src', 'main.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(work, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.equal((await req('GET', '/api/me')).json.files, true);

  const list = await req('GET', `/api/sessions/${desktopId}/files`);
  assert.equal(list.status, 200, JSON.stringify(list.json));
  assert.equal(list.json.entries[0].name, 'src');
  assert.ok(list.json.entries.some(e => e.name === 'pic.svg' && e.kind === 'image'));
  assert.deepEqual((await req('GET', `/api/sessions/${desktopId}/files?path=src`)).json.entries.map(e => e.name), ['main.ts']);

  const f = await req('GET', `/api/sessions/${desktopId}/file?path=${encodeURIComponent('src/main.ts')}`);
  assert.equal(f.json.text, 'export const x = 1;\n');

  const img = await fetch(`${base}/api/sessions/${desktopId}/raw?path=pic.svg`, { headers: { Cookie: cookie } });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/svg+xml');
  assert.match(img.headers.get('content-security-policy'), /sandbox/);
  assert.match(img.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal((await fetch(`${base}/api/sessions/${desktopId}/raw?path=pic.svg`)).status, 401, 'needs a login');
  assert.equal((await req('GET', `/api/sessions/${desktopId}/raw?path=src/main.ts`)).status, 415);

  for (const p of ['..', '../data/sessions.json', path.join(tmp, 'data', 'sessions.json')]) {
    const r = await req('GET', `/api/sessions/${desktopId}/file?path=${encodeURIComponent(p)}`);
    assert.ok([400, 403, 404].includes(r.status), `${p} -> ${r.status}`);
  }
  assert.match(fs.readFileSync(path.join(tmp, 'data', 'audit.log'), 'utf8'), /"action":"file_view".*"path":"src\/main.ts"/);
  cfg.fileBrowser = false;
});

// ---- the New session folder picker ----
test('folder picker: drives, the folders in a folder, a new folder; it needs a login', async () => {
  const roots = await req('GET', '/api/folders');
  assert.equal(roots.status, 200);
  assert.equal(roots.json.path, null);
  assert.ok(roots.json.roots.some(r => r.kind === 'home'));
  const made = await req('POST', '/api/folders', { parent: work, name: 'fresh-app', git: true });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  assert.equal(made.json.git, true);
  const inside = await req('GET', `/api/folders?path=${encodeURIComponent(work)}`);
  assert.ok(inside.json.folders.some(x => x.name === 'fresh-app' && x.git));
  assert.equal((await req('POST', '/api/folders', { parent: work, name: '../escape' })).status, 400);
  assert.equal((await fetch(`${base}/api/folders`)).status, 401);
  fs.rmSync(path.join(work, 'fresh-app'), { recursive: true, force: true });
});

// ---- git from the Changes tab, and a new session in its own worktree ----
test('a session in its own worktree; Claude drafts the commit message; commit; the worktree goes once clean', async () => {
  Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });
  const proj = path.join(tmp, 'gitproj');
  fs.mkdirSync(proj);
  const g = (...a) => execFileSync('git', ['-c', 'core.autocrlf=false', ...a], { cwd: proj, stdio: 'pipe', encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(proj, 'app.js'), 'let a = 1;\n'); g('add', '-A'); g('commit', '-q', '-m', 'first');
  cfg.fileBrowser = true;
  try {
    assert.equal((await req('GET', '/api/me')).json.git, true);
    const perm = sseWait('/api/events', ev => ev === 'permission');
    const r = await req('POST', '/api/sessions/new', { cwd: proj, text: 'Add a refund button', worktree: true });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.worktree.branch, 'handoff/add-a-refund-button');
    const wt = r.json.worktree.path;
    assert.equal(wt, path.join(proj, '.claude', 'worktrees', 'add-a-refund-button'));
    const p = await perm;
    await req('POST', `/api/permissions/${p.id}`, { allow: true });
    const id = r.json.sessionId;
    fs.writeFileSync(path.join(wt, 'app.js'), 'let a = 2;\n');
    assert.ok((await req('GET', '/api/projects')).json.some(x => x.name === 'gitproj · add-a-refund-button'), 'the worktree is named after its project');

    let c = (await req('GET', `/api/sessions/${id}/changes`)).json;
    assert.equal(c.worktree, 'add-a-refund-button');
    assert.deepEqual(c.files.map(f => f.path), ['app.js']);
    assert.equal((await req('POST', `/api/sessions/${id}/worktree/remove`)).status, 409, 'not while the session runs');

    const draft = await req('POST', `/api/sessions/${id}/commit-message`, { paths: ['app.js'] });
    assert.equal(draft.status, 200, JSON.stringify(draft.json));
    assert.match(draft.json.message, /^Fake commit message\n\nRead \d+ characters, no tools\.$/);
    const done = await req('POST', `/api/sessions/${id}/commit`, { message: 'Bump a', paths: ['app.js'] });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(g('log', '-1', '--format=%s', 'handoff/add-a-refund-button'), 'Bump a');
    assert.equal(fs.readFileSync(path.join(proj, 'app.js'), 'utf8'), 'let a = 1;\n', 'the main folder is untouched');
    const pushed = await req('POST', `/api/sessions/${id}/push`);
    assert.equal(pushed.status, 409, JSON.stringify(pushed.json));
    assert.equal((await req('POST', `/api/sessions/${id}/discard`, { path: 'app.js' })).status, 400, 'nothing left to discard');

    await req('POST', `/api/sessions/${id}/stop`);
    for (let i = 0; i < 50 && (await req('GET', `/api/sessions/${id}`)).json.run?.status !== 'exited' && runner.bySession(id); i++) await new Promise(r => setTimeout(r, 100));
    const gone = await req('POST', `/api/sessions/${id}/worktree/remove`);
    assert.equal(gone.status, 200, JSON.stringify(gone.json));
    assert.ok(!fs.existsSync(wt));
    assert.match(fs.readFileSync(path.join(tmp, 'data', 'audit.log'), 'utf8'), /"action":"git_commit".*"hash":"[0-9a-f]+"/);

    cfg.gitActions = false;
    assert.equal((await req('POST', `/api/sessions/${id}/commit`, { message: 'x' })).status, 404);
    assert.equal((await req('POST', '/api/sessions/new', { cwd: proj, text: 'x', worktree: true })).status, 403);
  } finally { cfg.gitActions = true; cfg.fileBrowser = false; }
});

// ---- page version: an open page reloads itself when this changes ----
test('the page version is the same on every route, and changes with the page settings', async () => {
  const v = (await req('GET', '/api/me')).json.version;
  assert.match(v, /^[0-9a-f]{16}$/);
  assert.equal((await sseWait('/api/events', ev => ev === 'hello')).version, v);
  assert.equal((await req('GET', '/api/live')).json.version, v);
  cfg.fileBrowser = !cfg.fileBrowser;
  try { assert.notEqual((await req('GET', '/api/me')).json.version, v); }
  finally { cfg.fileBrowser = !cfg.fileBrowser; }
  assert.equal((await req('GET', '/api/me')).json.version, v);
});

test('HANDOFF_AUDIT_TEXT=false keeps what prompts said out of the audit log', async () => {
  cfg.auditText = false;
  const perm = sseWait('/api/events', ev => ev === 'permission');
  const r = await req('POST', '/api/sessions/new', { cwd: work, text: 'my private words' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const p = await perm;
  await req('POST', `/api/permissions/${p.id}`, { allow: true });
  await req('POST', `/api/sessions/${r.json.sessionId}/stop`);
  await new Promise(res => setTimeout(res, 200));
  const lines = fs.readFileSync(path.join(tmp, 'data', 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const entry = lines.filter(l => l.action === 'session_new').pop();
  assert.equal(entry.sessionId, r.json.sessionId);
  assert.equal(entry.text, undefined);
  assert.ok(!JSON.stringify(lines).includes('my private words'));
  cfg.auditText = true;
});

test('search: across all chats, inside one chat, and a hit shown in context', async () => {
  const all = await req('GET', `/api/search?q=${encodeURIComponent('hello desktop')}`);
  assert.equal(all.status, 200, JSON.stringify(all.json));
  const r = all.json.results.find(x => x.sessionId === desktopId);
  assert.ok(r, 'the desktop chat is found');
  assert.match(r.hits[0].snippet, /hello from desktop/);
  const one = await req('GET', `/api/sessions/${desktopId}/search?q=there`);
  assert.deepEqual(one.json.results.map(x => x.sessionId), [desktopId]);
  const ctx = await req('GET', `/api/sessions/${desktopId}/around?offset=${r.hits[0].offset}`);
  assert.ok(ctx.json.events.some(e => e.hit && /hello from desktop/.test(e.text)));
  assert.equal((await fetch(`${base}/api/search?q=x`)).status, 401, 'needs a login');
});

test('photos: saved into the project for a session on the laptop, sent as image blocks to sessions Handoff runs', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]).toString('base64');
  // laptop session: through the inbox, as text naming the saved file (stop the process an earlier test left running first)
  await req('POST', `/api/sessions/${desktopId}/stop`);
  await new Promise(r => setTimeout(r, 300));
  fs.writeFileSync(path.join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: desktopId, cwd: work, status: 'idle', entrypoint: 'claude-desktop', name: 'Desktop task', messagingSocketPath: inboxPath }));
  inboxLines.length = 0;
  const live = await req('POST', `/api/sessions/${desktopId}/message`, { text: 'what is wrong here?', images: [{ media_type: 'image/png', data: png }] });
  assert.equal(live.status, 200, JSON.stringify(live.json));
  assert.equal(live.json.delivered, 'live');
  await new Promise(r => setTimeout(r, 200));
  const sent = inboxLines.find(l => l.type === 'user')?.message.content;
  assert.match(sent, /^what is wrong here\?\n\n\(I attached a photo from my phone: \.handoff-uploads\/[\w.-]+\.png/);
  const saved = sent.match(/\.handoff-uploads\/[\w.-]+\.png/)[0];
  assert.ok(fs.existsSync(path.join(work, saved)));
  fs.rmSync(path.join(home, 'sessions', `${process.pid}.json`));

  // a new session Handoff starts: image blocks in the prompt itself
  const perm = sseWait('/api/events', ev => ev === 'permission');
  const r = await req('POST', '/api/sessions/new', { cwd: work, text: 'describe it', images: [{ media_type: 'image/png', data: png }] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const p = await perm;
  await req('POST', `/api/permissions/${p.id}`, { allow: true });
  await new Promise(res => setTimeout(res, 300));
  const t = await req('GET', `/api/sessions/${r.json.sessionId}/transcript`);
  assert.deepEqual(t.json.events.filter(e => e.kind === 'user').map(e => e.text), ['describe it', '📷 Photo']);
  await req('POST', `/api/sessions/${r.json.sessionId}/stop`);
  assert.equal((await req('POST', '/api/sessions/new', { cwd: work, text: 'x', images: [{ media_type: 'image/png', data: 'AAAA' }] })).status, 415);
});

test('push: the page gets the public key; only real push services can be subscribed', async () => {
  const info = await req('GET', '/api/push');
  assert.equal(info.json.enabled, true);
  assert.equal(Buffer.from(info.json.publicKey, 'base64url').length, 65);
  const keys = { p256dh: Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]).toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  assert.equal((await req('POST', '/api/push/subscribe', { subscription: { endpoint: 'https://127.0.0.1:7870/send', keys } })).status, 400);
  const ok = await req('POST', '/api/push/subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/test-device', keys } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal((await req('GET', '/api/push')).json.devices, 1);
  await req('POST', '/api/push/unsubscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/test-device' });
  assert.equal((await req('GET', '/api/push')).json.devices, 0);
  assert.equal((await req('GET', '/api/me')).json.push, true);
});

test('the page loads its script and styles by versioned addresses, so no cache can serve old ones', async () => {
  const html = await (await fetch(base + '/')).text();
  const js = /src="\/app\.js\?v=([0-9a-f]{12})"/.exec(html), css = /href="\/style\.css\?v=([0-9a-f]{12})"/.exec(html);
  const theme = /src="\/theme\.js\?v=([0-9a-f]{12})"/.exec(html);
  assert.ok(js && css && theme, html);
  assert.equal(js[1], css[1]);
  assert.equal(js[1], theme[1]);
  const r = await fetch(`${base}/app.js?v=${js[1]}`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  assert.equal((await (await fetch(base + '/some/spa/route')).text()).includes(`/app.js?v=${js[1]}`), true);
});

test('a share that reaches the server (service worker not installed yet) opens the New session page', async () => {
  const fd = new FormData();
  fd.append('text', 'Look at this');
  const r = await fetch(base + '/share', { method: 'POST', body: fd, redirect: 'manual' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/#/shared?shared=0');
  const m = await (await fetch(base + '/manifest.webmanifest')).json();
  assert.equal(m.share_target.action, '/share');
  assert.deepEqual(m.shortcuts.map(s => s.url), ['/#/new', '/#/?search=1']);
});

test('a chained step queued from the web app is sent to the chat when it is idle, then the queue is empty', async () => {
  const r = await req('POST', `/api/sessions/${desktopId}/queue`, { text: 'then run the tests' });
  assert.equal(r.status, 200);
  // this chat is driven by Handoff by now (earlier tests resumed it), so the step goes to that process
  let seen = false;
  for (let i = 0; i < 80 && !seen; i++) {
    await new Promise(res => setTimeout(res, 100));
    const t = await req('GET', `/api/sessions/${desktopId}/transcript`);
    seen = t.json.events.some(e => e.kind === 'user' && e.text.includes('then run the tests'));
  }
  assert.ok(seen, 'the step reached the chat');
  assert.deepEqual((await req('GET', `/api/sessions/${desktopId}/queue`)).json.steps, []);
  assert.equal((await req('POST', `/api/sessions/${desktopId}/queue`, { text: ' ' })).status, 400);
  assert.equal((await req('POST', '/api/sessions/00000000-0000-4000-8000-000000000000/queue', { text: 'x' })).status, 404);
});

test('a question in a Handoff session: shown, alerted, and answered as the tool\'s result (as Claude Desktop does)', async () => {
  const asked = sseWait('/api/events', ev => ev === 'question');
  const r = await req('POST', '/api/sessions/new', { cwd: work, text: 'ask:paint' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const sid = r.json.sessionId;
  const ev = await asked;
  assert.equal(ev.sessionId, sid);
  // not shown as a tool approval
  assert.ok(![...runner.permissions.values()].some(p => p.public.tool === 'AskUserQuestion'), 'not shown as a tool approval');
  const info = await req('GET', `/api/sessions/${sid}`);
  assert.deepEqual(info.json.question.questions.map(q => q.header), ['Colour', 'Extras']);
  assert.equal(info.json.question.questions[1].multiSelect, true);
  const n = info.json.question.questions.flatMap(q => q.options.map(o => o.n)); // 1..4 across both
  const done = sseWait(`/api/sessions/${sid}/stream?from=0`, (e, d) => e === 'msg' && d.kind === 'assistant' && /picked:/.test(d.text));
  const a = await req('POST', `/api/sessions/${sid}/answer`, { perQuestion: [{ picks: [n[1]] }, { picks: [n[2], n[3]], text: 'and a border' }] });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(a.json.delivered, 'answered');
  const msg = await done;
  assert.deepEqual(JSON.parse(msg.text.replace(/^picked: /, '')), { 'Which colour?': 'Blue', 'Which extras?': 'Stripes, Dots, and a border' });
  assert.equal((await req('GET', `/api/sessions/${sid}`)).json.question, null, 'nothing left to answer');
  assert.equal((await req('POST', `/api/sessions/${sid}/answer`, { picks: [1] })).status, 409);
});

test('compact: a Handoff session gets "/compact"; one open in Claude Desktop is refused with what to do', async () => {
  // a chat open in Claude Desktop (and not run by Handoff)
  const deskId = crypto.randomUUID();
  fs.writeFileSync(path.join(home, 'projects', projKey, deskId + '.jsonl'), JSON.stringify({ type: 'user', uuid: 'd1', timestamp: new Date().toISOString(), cwd: work, message: { role: 'user', content: 'on the laptop' } }) + '\n');
  fs.writeFileSync(path.join(home, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: deskId, cwd: work, status: 'idle', entrypoint: 'claude-desktop', messagingSocketPath: inboxPath }));
  const live = await req('POST', `/api/sessions/${deskId}/compact`, {});
  assert.equal(live.status, 409);
  assert.match(live.json.error, /type \/compact there/);
  fs.rmSync(path.join(home, 'sessions', `${process.pid}.json`));

  const r = await req('POST', '/api/sessions/new', { cwd: work, text: 'plain:hello' });
  const sid = r.json.sessionId;
  await sseWait(`/api/sessions/${sid}/stream?from=0`, (e, d) => e === 'msg' && d.kind === 'assistant' && /echo/.test(d.text));
  await new Promise(res => setTimeout(res, 300));
  const done = sseWait(`/api/sessions/${sid}/stream?from=0`, (e, d) => e === 'msg' && d.kind === 'assistant' && /compacted:/.test(d.text));
  const c = await req('POST', `/api/sessions/${sid}/compact`, { focus: 'keep the API\ndesign' });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  const msg = await done;
  assert.match(msg.text, /\/compact keep the API design/);
  assert.equal((await req('POST', '/api/sessions/00000000-0000-4000-8000-000000000000/compact', {})).status, 404);
  await req('POST', `/api/sessions/${sid}/stop`, {});
});

test('shared files: saved in the project\'s .handoff-uploads and named in the message; limits checked', async () => {
  for (const run of (await req('GET', '/api/live')).json.runs) await req('POST', `/api/sessions/${run.sessionId}/stop`, {});
  await new Promise(res => setTimeout(res, 300));
  const data = Buffer.from('id,amount\n1,20\n').toString('base64');
  const r = await req('POST', '/api/sessions/new', { cwd: work, text: 'plain:what is in this?', files: [{ name: 'report.csv', type: 'text/csv', data }] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const msg = await sseWait(`/api/sessions/${r.json.sessionId}/stream?from=0`, (e, d) => e === 'msg' && d.kind === 'assistant' && /echo/.test(d.text));
  const saved = /(\.handoff-uploads\/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}-report\.csv) \(report\.csv\)/.exec(msg.text);
  assert.ok(saved, msg.text);
  assert.equal(fs.readFileSync(path.join(work, saved[1]), 'utf8'), 'id,amount\n1,20\n');
  // into an existing chat
  await new Promise(res => setTimeout(res, 300));
  const m = await req('POST', `/api/sessions/${r.json.sessionId}/message`, { text: 'plain:and this', files: [{ name: '../../evil name.txt', data: Buffer.from('x').toString('base64') }] });
  assert.equal(m.status, 200, JSON.stringify(m.json));
  const msg2 = await sseWait(`/api/sessions/${r.json.sessionId}/stream?from=0`, (e, d) => e === 'msg' && d.kind === 'assistant' && /and this/.test(d.text));
  assert.match(msg2.text, /\.handoff-uploads\/[\w-]+-evil-name\.txt \(evil name\.txt\)/);
  assert.equal((await req('POST', '/api/sessions/new', { cwd: work, text: 'x', files: Array(7).fill({ name: 'a.txt', data }) })).status, 400);
  assert.equal((await req('POST', '/api/sessions/new', { cwd: work, text: 'x', files: [{ name: 'a.txt', data: '' }] })).status, 400);
  await req('POST', `/api/sessions/${r.json.sessionId}/stop`, {});
});

test('teammates: an invite link, a viewer who can only look, an approver who can also approve, removal', async () => {
  _resetTotpReplay();
  assert.equal((await req('POST', '/api/team/invite', { name: 'Sara', role: 'viewer', code: '000000' })).status, 401, 'asks for the 2FA code again');
  _resetTotpReplay();
  const inv = await req('POST', '/api/team/invite', { name: 'Sara', role: 'viewer', code: totpAt(secret, Math.floor(Date.now() / 30000)) });
  assert.equal(inv.status, 200, JSON.stringify(inv.json));
  const t = new URL(inv.json.link, base).hash.split('t=')[1];
  const anon = { Cookie: '' };
  assert.deepEqual((await req('GET', `/api/team/join?t=${t}`, null, anon)).json, { name: 'Sara', role: 'viewer' });
  assert.equal((await req('POST', '/api/team/join', { token: t, password: 'short' }, anon)).status, 400);
  const joined = await req('POST', '/api/team/join', { token: t, password: 'sara-password-1' }, anon);
  assert.equal(joined.status, 200);
  assert.equal((await req('POST', '/api/team/join', { token: t, password: 'sara-password-1' }, anon)).status, 410, 'the link works once');
  // signs in with name + password
  assert.equal((await req('POST', '/api/login', { name: 'Sara', password: 'wrong-password' }, anon)).status, 401);
  const login = await req('POST', '/api/login', { name: 'sara', password: 'sara-password-1' }, anon);
  assert.equal(login.status, 200);
  const sara = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const me = await req('GET', '/api/me', null, sara);
  assert.equal(me.json.user.role, 'viewer');
  assert.equal(me.json.whatsapp, undefined);
  for (const u of ['/api/live', '/api/projects', '/api/options']) assert.equal((await req('GET', u, null, sara)).status, 200, u);
  for (const [m, u, b] of [['POST', '/api/sessions/new', { cwd: work, text: 'x' }], ['GET', '/api/team'], ['GET', '/api/keys'], ['GET', '/api/usage'], ['GET', '/api/folders'],
    ['GET', `/api/sessions/${desktopId}/files`], ['POST', '/api/permissions/abcdef1234', { allow: true }], ['POST', '/api/logout-all', {}], ['POST', '/api/schedules', {}]]) {
    assert.equal((await req(m, u, b, sara)).status, 403, `${m} ${u}`);
  }
  // approver: approvals and answers get through (this one isn't pending: 404, not 403)
  const sid = (await req('GET', '/api/team')).json.people.find(p => p.name === 'Sara').id;
  assert.equal((await req('POST', `/api/team/${sid}`, { role: 'approver' })).status, 200);
  assert.equal((await req('POST', '/api/permissions/abcdef1234', { allow: true }, sara)).status, 404);
  assert.equal((await req('POST', '/api/sessions/new', { cwd: work, text: 'x' }, sara)).status, 403);
  // files only when the owner allows it
  assert.equal((await req('POST', '/api/team/files', { on: true })).status, 200);
  assert.notEqual((await req('GET', `/api/sessions/${desktopId}/files`, null, sara)).status, 403);
  await req('POST', '/api/team/files', { on: false });
  // the audit log says who
  const lines = fs.readFileSync(path.join(tmp, 'data', 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(lines.some(l => l.action === 'permission' && l.by === 'Sara'));
  assert.ok((await req('GET', `/api/team/${sid}/activity`)).json.entries.some(e => e.action === 'login_ok'));
  // removed: signed out at once
  assert.equal((await req('DELETE', `/api/team/${sid}`)).status, 200);
  assert.equal((await req('GET', '/api/live', null, sara)).status, 401);
});
