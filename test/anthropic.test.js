// The Anthropic-compatible endpoint (POST /api/v1/messages): requests as the Anthropic SDKs send them
// (x-api-key, anthropic-version, base URL /api + /v1/messages), replies and streaming events in the
// Messages API's shapes, continuing a conversation, errors, and the models list in both shapes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-anth-')));
const home = path.join(tmp, 'claude');
process.env.HANDOFF_DATA_DIR = path.join(tmp, 'data');
process.env.HANDOFF_ENV_FILE = path.join(tmp, 'none.env');
process.env.FAKE_CLAUDE_HOME = home;
fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });

const { loadConfig } = await import('../src/config.js');
const { createServer } = await import('../src/server.js');
const cfg = loadConfig();
Object.assign(cfg, { claudeHome: home, api: true, web: false, search: false, apiDir: path.join(tmp, 'chats'), maxConcurrentRuns: 6 });
const { server, core } = createServer(cfg, { claudePath: path.join(ROOT, 'test', 'fake-claude.js'), log: () => {} });
await new Promise(r => server.listen(0, '127.0.0.1', r));
// what an SDK is given as base_url: it adds /v1/messages
const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
test.after(async () => { server.close(); await new Promise(r => setTimeout(r, 1500)); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ } });
const k = core.keys.create({ name: 'Chat app', preset: 'chat', rateLimit: 600, maxTurns: 10 });
const sdkHeaders = { 'x-api-key': k.key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', accept: 'application/json' };
const create = async (body, headers = {}) => {
  const r = await fetch(baseUrl + '/v1/messages', { method: 'POST', headers: { ...sdkHeaders, ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* stream */ }
  return { status: r.status, body: json, text };
};
const events = text => text.split('\n\n').map(b => ({ event: /^event: (.*)$/m.exec(b)?.[1], data: /^data: (.*)$/m.exec(b)?.[1] })).filter(e => e.event).map(e => ({ event: e.event, data: JSON.parse(e.data) }));

let firstSession, firstReply;
test('a message, in the Messages API shape', async () => {
  const r = await create({ model: 'default', max_tokens: 1024, temperature: 0.2, system: 'Be brief.', messages: [{ role: 'user', content: 'hello there' }] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.type, 'message');
  assert.match(r.body.id, /^msg_/);
  assert.equal(r.body.role, 'assistant');
  assert.deepEqual(r.body.content, [{ type: 'text', text: 'echo: hello there' }]);
  assert.equal(r.body.stop_reason, 'end_turn');
  assert.equal(r.body.stop_sequence, null);
  for (const f of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) assert.equal(typeof r.body.usage[f], 'number', f);
  firstSession = r.body.handoff.sessionId;
  firstReply = r.body.content[0].text;
  assert.ok(firstSession);
});

test('the whole history sent again (content as blocks) continues the same session', async () => {
  const r = await create({ model: 'default', max_tokens: 1024, messages: [
    { role: 'user', content: [{ type: 'text', text: 'hello there' }] },
    { role: 'assistant', content: [{ type: 'text', text: firstReply }] },
    { role: 'user', content: [{ type: 'text', text: 'and now?' }] }] });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.handoff.sessionId, firstSession);
  assert.equal(r.body.content[0].text, 'echo: and now?');
});

test('streaming: message_start, a text block, message_delta and message_stop', async () => {
  const r = await create({ model: 'default', max_tokens: 1024, stream: true, messages: [{ role: 'user', content: 'stream please' }] });
  assert.equal(r.status, 200);
  const ev = events(r.text);
  const names = ev.map(e => e.event).filter(n => n !== 'ping');
  assert.equal(names[0], 'message_start');
  assert.equal(names[names.length - 1], 'message_stop');
  assert.equal(names[names.length - 2], 'message_delta');
  for (const e of ev) assert.equal(e.data.type, e.event, 'each data carries its type');
  assert.equal(ev[0].data.message.type, 'message');
  const start = ev.find(e => e.event === 'content_block_start');
  assert.deepEqual(start.data.content_block, { type: 'text', text: '' });
  const text = ev.filter(e => e.event === 'content_block_delta').map(e => e.data.delta.text).join('');
  assert.equal(text, 'echo: stream please');
  assert.ok(ev.some(e => e.event === 'content_block_stop' && e.data.index === start.data.index));
  const delta = ev.find(e => e.event === 'message_delta');
  assert.equal(delta.data.delta.stop_reason, 'end_turn');
  assert.equal(typeof delta.data.usage.output_tokens, 'number');
});

test('images as base64 blocks are taken; URLs, your own tools and a prefilled answer are refused in the API\'s error shape', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const ok = await create({ model: 'default', max_tokens: 100, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }, { type: 'text', text: 'what is this' }] }] });
  assert.equal(ok.status, 200, ok.text);
  const url = await create({ model: 'default', max_tokens: 100, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }] }] });
  assert.equal(url.status, 400);
  assert.equal(url.body.type, 'error');
  assert.equal(url.body.error.type, 'invalid_request_error');
  const tools = await create({ model: 'default', max_tokens: 100, tools: [{ name: 'x', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(tools.status, 400);
  assert.match(tools.body.error.message, /own tools/);
  const prefill = await create({ model: 'default', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Sure' }] });
  assert.equal(prefill.status, 400);
});

const say = (text, more = {}) => ({ model: 'default', max_tokens: 1024, messages: [{ role: 'user', content: text }], ...more });
const argsOf = async (body, headers) => JSON.parse((await create(body, headers)).body.content[0].text);
const sealed = a => {
  const after = f => a.args[a.args.indexOf(f) + 1];
  assert.equal(after('--tools'), '');
  assert.equal(after('--setting-sources'), '');
  for (const f of ['--strict-mcp-config', '--safe-mode', '--disable-slash-commands', '--system-prompt']) assert.ok(a.args.includes(f), f);
  assert.equal(a.env.attachments, '1', '@paths stay text');
  return after('--system-prompt');
};

test('a key without tools: nothing of the computer reaches the answer', async () => {
  assert.equal(sealed(await argsOf(say('args:', { system: 'Be kind.' }))), 'Be kind.', 'instead of Claude Code\'s own, which describes the computer');
  // text that looks like a command is only text; a file outside the folder is refused as for any key
  assert.match((await create(say('/context what is it?'))).body.content[0].text, /^echo:\s+\/context what is it\?$/);
  assert.equal((await create(say('see @"C:/Users/me/secret file.txt"'))).status, 400);
});

test('a key without tools stays sealed in its own session after the web app used it', async () => {
  const id = (await create(say('mine'))).body.handoff.sessionId;
  await core.runner.send({ sessionId: id, cwd: core.runner.bySession(id)?.cwd, text: 'plain: from the web app' });
  while (!core.runner.isIdle(core.runner.bySession(id))) await new Promise(r => setTimeout(r, 50));
  sealed(await argsOf(say('args: again'), { 'x-handoff-session': id }));
});

test('a Claude Code that can\'t be sealed is refused for a key without tools', async () => {
  const known = core.runner._features;
  core.runner._features = { at: Date.now(), set: new Set([...known.set].filter(f => f !== '--safe-mode')) };
  try { const r = await create(say('hello, old one')); assert.equal(r.status, 501, r.text); }
  finally { core.runner._features = known; }
});

test('a wrong key is an authentication_error, in the Messages API shape', async () => {
  const r = await create({ model: 'default', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'hk_nope' });
  assert.equal(r.status, 401);
  assert.deepEqual(Object.keys(r.body), ['type', 'error']);
  assert.equal(r.body.error.type, 'authentication_error');
});

test('models: one list in both shapes, and one model', async () => {
  const r = await fetch(baseUrl + '/v1/models', { headers: sdkHeaders });
  const j = await r.json();
  assert.equal(j.object, 'list', "OpenAI's shape");
  assert.equal(j.has_more, false, "Anthropic's shape");
  assert.equal(j.first_id, j.data[0].id);
  const m = j.data[0];
  assert.equal(m.type, 'model');
  assert.equal(m.object, 'model');
  assert.ok(m.display_name);
  const one = await fetch(baseUrl + `/v1/models/${encodeURIComponent(m.id)}`, { headers: sdkHeaders });
  assert.equal(one.status, 200);
  assert.equal((await one.json()).id, m.id);
});
