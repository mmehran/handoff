// Self-repair: the WhatsApp sender restarted when it's down (with back-off), an unlinked phone only
// reported, and tunnel outages reported once they're over.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Repairs } from '../src/repair.js';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-repair-')));
let n = 0;
function setup({ state = 'running', url = 'http://127.0.0.1:7870', dockerDown = false } = {}) {
  let t = Date.parse('2026-12-14T10:00:00Z');
  const sent = [], calls = [], started = [];
  const notifier = { on: true, problem: null, notice: m => sent.push(m) };
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (dockerDown) throw Object.assign(new Error('exit 1'), { stderr: 'error during connect: the docker daemon is not running' });
    if (args[0] === 'inspect') return state;
    return 'handoff-whatsapp';
  };
  const desktop = path.join(tmp, 'Docker Desktop.exe');
  fs.writeFileSync(desktop, '');
  const r = new Repairs({ dataDir: path.join(tmp, String(n++)), notifier, cfg: { notify: { url } }, now: () => t, exec, tickEvery: 0, dockerDesktop: desktop, startApp: p => started.push(p) });
  return { r, notifier, sent, calls, started, later: ms => { t += ms; } };
}

test('a sender cut off from WhatsApp is restarted after 2 minutes, then retried with back-off', async () => {
  const { r, notifier, sent, calls, later } = setup();
  notifier.problem = 'offline';
  await r.tick();
  later(60e3); await r.tick();
  assert.deepEqual(calls, [], 'not yet: it may reconnect by itself');
  later(61e3); await r.tick();
  assert.deepEqual(calls, ['docker inspect -f {{.State.Status}} handoff-whatsapp', 'docker restart handoff-whatsapp']);
  later(60e3); await r.tick();
  assert.equal(calls.length, 2, 'next try after 5 minutes');
  later(5 * 60e3); await r.tick();
  assert.equal(calls.length, 4);
  assert.match(r.view().history[0].text, /restarted it/);
  notifier.problem = null;
  await r.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /WhatsApp alerts are working again/);
});

test('a stopped sender is started; giving up after three tries says so once', async () => {
  const { r, notifier, sent, calls, later } = setup({ state: 'exited' });
  notifier.problem = 'not-running';
  await r.tick(); later(3 * 60e3); await r.tick();
  assert.equal(calls[1], 'docker start handoff-whatsapp');
  for (const m of [5, 15, 60, 60, 60]) { later(m * 60e3 + 1); await r.tick(); }
  assert.equal(calls.filter(c => c.startsWith('docker start')).length, 3);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /still down/);
});

test("Docker not running: Docker Desktop is started", async () => {
  const { r, notifier, started, later } = setup({ dockerDown: true });
  notifier.problem = 'not-running';
  await r.tick(); later(3 * 60e3); await r.tick();
  assert.equal(started.length, 1);
  assert.match(r.view().history[0].text, /started Docker Desktop/);
});

test('an unlinked phone is reported once and never restarted; a remote sender or "off" is left alone', async () => {
  let s = setup();
  s.notifier.problem = 'unlinked';
  await s.r.tick(); s.later(10 * 60e3); await s.r.tick();
  assert.deepEqual(s.calls, []);
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].body, /qr/);

  s = setup({ url: 'https://wa.example.com' });
  s.notifier.problem = 'offline';
  await s.r.tick(); s.later(10 * 60e3); await s.r.tick();
  assert.deepEqual(s.calls, []);

  s = setup();
  s.r.set({ enabled: false });
  s.notifier.problem = 'offline';
  await s.r.tick(); s.later(10 * 60e3); await s.r.tick();
  assert.deepEqual(s.calls, []);
});

test('tunnel outages: a long one is reported when it is over, a still-going one after 10 minutes', () => {
  const { r, sent, later } = setup();
  r.tunnelEvent({ type: 'trouble', why: 'lost connection to Cloudflare' });
  later(20e3);
  r.tunnelEvent({ type: 'recovered' });
  assert.equal(sent.length, 0, '20 seconds: not worth a message');

  r.tunnelEvent({ type: 'trouble', why: 'lost connection to Cloudflare' });
  r.tunnelEvent({ type: 'restart', why: 'no connection to Cloudflare for 30s' });
  later(11 * 60e3);
  r.tunnelEvent({ type: 'restart', why: 'not connected after 90s' });
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /unreachable/);
  later(60e3);
  r.tunnelEvent({ type: 'recovered' });
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /reachable again/);
  assert.match(sent[1].body, /12 min/);
  assert.match(r.view().history[0].text, /restarted the tunnel 2 times/);
});
