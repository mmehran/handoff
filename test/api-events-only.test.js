// The API's event stream on an install with only the API (no web app, no WhatsApp): a real turn's
// approval and end still arrive.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-apionly-')));
process.env.HANDOFF_DATA_DIR = path.join(tmp, 'data');
process.env.HANDOFF_ENV_FILE = path.join(tmp, 'no.env');
process.env.FAKE_CLAUDE_HOME = path.join(tmp, 'claude');
const { loadConfig } = await import('../src/config.js');
const { createServer } = await import('../src/server.js');
const { KeyStore } = await import('../src/apikeys.js');

const work = path.join(tmp, 'work');
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(path.join(tmp, 'claude', 'sessions'), { recursive: true });
const cfg = loadConfig();
Object.assign(cfg, { claudeHome: path.join(tmp, 'claude'), api: true, web: false, search: false, apiDir: path.join(tmp, 'chats') });
cfg.notify = { ...(cfg.notify || {}), enabled: false };
const made = new KeyStore({ cfg }).create({ name: 'full', scopes: ['read', 'chat', 'approve', 'files', 'git'], modes: ['manual', 'plan', 'acceptEdits', 'auto', 'dontAsk'], rateLimit: 600 });
const { server } = createServer(cfg, { claudePath: path.join(ROOT, 'test', 'fake-claude.js'), log: () => {} });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/api/v1`;
test.after(() => server.close());
const auth = { Authorization: `Bearer ${made.key}` };

test('API only: the event stream still hears a real turn', async () => {
  const ac = new AbortController();
  const r = await fetch(base + '/events', { headers: auth, signal: ac.signal });
  const reader = r.body.getReader(), dec = new TextDecoder();
  let buf = '', pending = null;
  const seen = [];
  const end = Date.now() + 15000;
  try {
    while (Date.now() < end && !seen.includes('session.done')) {
      pending ||= reader.read();
      const x = await Promise.race([pending, new Promise(res => setTimeout(() => res(null), 300))]);
      if (!x) continue;
      pending = null;
      if (x.done) break;
      buf += dec.decode(x.value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1];
        if (!ev) continue;
        seen.push(ev);
        if (ev === 'ready') fetch(base + '/sessions', { method: 'POST', headers: auth, body: JSON.stringify({ prompt: 'write it', wait: 0 }) });
        if (ev === 'session.approval') fetch(base + `/approvals/${JSON.parse(data).approval.id}`, { method: 'POST', headers: auth, body: JSON.stringify({ allow: true }) });
      }
    }
  } finally { ac.abort(); }
  assert.ok(seen.includes('session.approval'), seen.join(', '));
  assert.ok(seen.includes('session.done'), seen.join(', '));
});
