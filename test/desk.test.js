// Permission dialogs of laptop chats (Claude Desktop, terminal) answered on the phone: the hook in
// Claude Code's settings, the hook script talking to a real server, and handing back to the laptop.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-desk-')));
const home = path.join(tmp, 'claude-home');
fs.mkdirSync(home, { recursive: true });
process.env.HANDOFF_DATA_DIR = path.join(tmp, 'data');
process.env.HANDOFF_ENV_FILE = path.join(tmp, 'no-such.env');
process.env.FAKE_CLAUDE_HOME = home;

const { loadConfig } = await import('../src/config.js');
const { createServer } = await import('../src/server.js');
const { hashPassword } = await import('../src/auth.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const hookScript = path.join(here, '..', 'scripts', 'permission-hook.js');
let touched = Date.now() - 10 * 60e3; // the laptop last touched 10 minutes ago
const cfg = loadConfig();
Object.assign(cfg, { claudeHome: home, passwordHash: hashPassword('test-password-123'), totpEnabled: false, publicHostname: '' });
cfg.notify = { ...(cfg.notify || {}), enabled: false };
cfg.deskIdle = async () => Date.now() - touched;
cfg.deskTiming = { pollMs: 100, waitMs: 4000 };
const { server } = createServer(cfg, { claudePath: path.join(here, 'fake-claude.js'), log: () => {} });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const endpoint = path.join(tmp, 'data', 'hook.json');
let cookie = '';
async function req(method, url, body, headers = {}) {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', 'X-Handoff': '1', Cookie: cookie, ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}
const login = await req('POST', '/api/login', { password: 'test-password-123' });
cookie = (login.headers.get('set-cookie') || '').split(';')[0];
test.after(() => server.close());

// run the hook as Claude Code would: the request on stdin, the decision (if any) on stdout
function runHook(input, env = {}) {
  const e = { ...process.env, ...env };
  if (!('HANDOFF_RUN' in env)) delete e.HANDOFF_RUN;
  const p = spawn(process.execPath, [hookScript, endpoint], { env: e, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stdin.end(JSON.stringify(input));
  return new Promise(r => p.on('exit', code => r({ code, out: out ? JSON.parse(out) : null })));
}
const ask = (tool = 'Bash', toolInput = { command: 'rm -rf build' }) => ({
  session_id: crypto.randomUUID(), cwd: tmp, hook_event_name: 'PermissionRequest', permission_mode: 'default', tool_name: tool, tool_input: toolInput
});
async function pending(sessionId, timeout = 3000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const p = (await req('GET', '/api/live')).json.permissions.find(x => x.sessionId === sessionId);
    if (p) return p;
    await new Promise(r => setTimeout(r, 50));
  }
  return null;
}

test('the hook is added to and removed from Claude Code settings, keeping everything else', async () => {
  const file = path.join(home, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ model: 'opus', hooks: { PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other-hook' }] }] } }));
  let v = (await req('GET', '/api/desk-approvals')).json;
  assert.equal(v.installed, false);
  assert.equal(v.mode, 'away');
  v = (await req('POST', '/api/desk-approvals/install')).json;
  assert.equal(v.installed, true);
  let s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(s.model, 'opus');
  assert.equal(s.hooks.PermissionRequest.length, 2, 'the other hook is kept');
  const ours = s.hooks.PermissionRequest[1];
  assert.equal(ours.matcher, '*');
  assert.match(ours.hooks[0].command, /permission-hook\.js" ".*hook\.json"$/);
  assert.equal(ours.hooks[0].timeout, 600);
  assert.ok(fs.existsSync(file + '.handoff-backup'), 'the original is backed up once');
  await req('POST', '/api/desk-approvals/install'); // twice: still one of ours
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PermissionRequest.length, 2);
  v = (await req('POST', '/api/desk-approvals/uninstall')).json;
  assert.equal(v.installed, false);
  s = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(s, { model: 'opus', hooks: { PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other-hook' }] }] } });
  assert.equal((await req('POST', '/api/desk-approvals', { mode: 'sometimes' })).status, 400);
});

test('away from the laptop: the question goes to the phone, and Allow or Deny goes back to Claude Code', async () => {
  await req('POST', '/api/desk-approvals', { mode: 'away', awayMinutes: 3 });
  touched = Date.now() - (10 * 60e3);
  const a = ask();
  const hook = runHook(a);
  const p = await pending(a.session_id);
  assert.ok(p, 'listed with the approvals');
  assert.equal(p.where, 'laptop');
  assert.equal(p.tool, 'Bash');
  assert.match(p.input, /rm -rf build/);
  assert.equal((await req('POST', `/api/permissions/${p.id}`, { allow: true })).status, 200);
  const r = await hook;
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });

  const b = ask('Write', { file_path: 'x.txt', content: 'hi' });
  const hook2 = runHook(b);
  const p2 = await pending(b.session_id);
  await req('POST', `/api/permissions/${p2.id}`, { allow: false });
  const r2 = await hook2;
  assert.equal(r2.out.hookSpecificOutput.decision.behavior, 'deny');
  assert.match(r2.out.hookSpecificOutput.decision.message, /Denied/);
});

test('at the laptop, switched off, or a question: the laptop asks as usual', async () => {
  await req('POST', '/api/desk-approvals', { mode: 'away', awayMinutes: 3 });
  touched = Date.now() - (20e3); // touched 20 s ago
  let r = await runHook(ask());
  assert.deepEqual(r, { code: 0, out: null });
  touched = Date.now() - (10 * 60e3);
  r = await runHook(ask('AskUserQuestion', { questions: [] }));
  assert.equal(r.out, null, 'a multiple-choice question stays on the laptop');
  await req('POST', '/api/desk-approvals', { mode: 'off' });
  r = await runHook(ask());
  assert.equal(r.out, null);
  r = await runHook(ask(), { HANDOFF_RUN: '1' });
  assert.equal(r.out, null, "Handoff's own runs are left alone");
});

test('coming back to the laptop, or no answer in time, hands the question back to it', async () => {
  await req('POST', '/api/desk-approvals', { mode: 'always' });
  touched = Date.now() - (60e3);
  const a = ask();
  const hook = runHook(a);
  assert.ok(await pending(a.session_id));
  touched = Date.now() - (0); // a key press
  const r = await hook;
  assert.equal(r.out, null);
  assert.equal(await pending(a.session_id, 300), null, 'no longer listed');

  touched = Date.now() - (60e3);
  const b = ask();
  const t = Date.now();
  const r2 = await runHook(b);
  assert.equal(r2.out, null);
  assert.ok(Date.now() - t >= 3500, 'waited for the phone first: ' + (Date.now() - t));
});

test('the hook address takes only the secret, from this computer', async () => {
  const body = ask();
  assert.equal((await req('POST', '/api/hook/permission', body, { 'X-Hook-Token': 'nope' })).status, 403);
  const { token } = JSON.parse(fs.readFileSync(endpoint, 'utf8'));
  assert.equal((await req('POST', '/api/hook/permission', body, { 'X-Hook-Token': token, 'CF-Connecting-IP': '1.2.3.4' })).status, 403, 'not through the tunnel');
  await req('POST', '/api/desk-approvals', { mode: 'off' });
  const ok = await req('POST', '/api/hook/permission', body, { 'X-Hook-Token': token });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.decision, null);
});

test('Send a test: goes to the phone even when off or at the laptop, and waits for the answer', async () => {
  await req('POST', '/api/desk-approvals', { mode: 'off' });
  touched = Date.now();
  assert.equal((await req('POST', '/api/desk-approvals/test')).status, 200);
  const p = await pending('00000000-0000-4000-8000-000000000000');
  assert.ok(p);
  assert.equal(p.test, true);
  touched = Date.now(); // using the laptop doesn't take a test back
  await new Promise(r => setTimeout(r, 400));
  assert.ok(await pending(p.sessionId, 100), 'still waiting');
  assert.equal((await req('POST', `/api/permissions/${p.id}`, { allow: true })).status, 200);
});
