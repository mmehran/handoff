// Scheduled prompts: when each runs next, running one and sending its reply, failures and missed runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Schedules, nextRun, describeWhen } from '../src/schedules.js';
import { httpErr } from '../src/runner.js';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sched-')));
const local = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();

test('next run: daily on chosen days, every N hours, once', () => {
  const wed10 = local(2026, 12, 9, 10, 0); // a Wednesday
  assert.equal(new Date(wed10).getDay(), 3);
  assert.equal(nextRun({ kind: 'daily', time: '09:00', days: [0, 1, 2, 3, 4, 5, 6] }, wed10), local(2026, 12, 10, 9, 0));
  assert.equal(nextRun({ kind: 'daily', time: '11:30', days: [3] }, wed10), local(2026, 12, 9, 11, 30), 'later today');
  assert.equal(nextRun({ kind: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] }, local(2026, 12, 11, 10, 0)), local(2026, 12, 14, 9, 0), 'Friday -> Monday');
  const start = new Date(wed10).toISOString();
  assert.equal(nextRun({ kind: 'hours', every: 4, start }, wed10 + 3600e3), wed10 + 4 * 3600e3);
  assert.equal(nextRun({ kind: 'hours', every: 4, start }, wed10 + 4 * 3600e3), wed10 + 8 * 3600e3);
  assert.equal(nextRun({ kind: 'once', at: new Date(wed10 + 60e3).toISOString() }, wed10), wed10 + 60e3);
  assert.equal(nextRun({ kind: 'once', at: new Date(wed10 - 60e3).toISOString() }, wed10), null);
  assert.equal(describeWhen({ kind: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] }), 'weekdays at 09:00');
  assert.equal(describeWhen({ kind: 'hours', every: 6 }), 'every 6 hours');
});

function fakeRunner() {
  const r = new EventEmitter();
  r.sent = [];
  r.block = null;
  r.send = async opts => {
    if (r.block) throw httpErr(429, r.block);
    r.sent.push(opts);
    return { sessionId: opts.sessionId || `0000000${r.sent.length}-0000-4000-8000-000000000000`, runId: `run${r.sent.length}` };
  };
  r.bySession = () => null;
  r.isIdle = () => true;
  return r;
}

test('a due schedule runs, and its reply goes out; continue reuses the chat', async () => {
  let t = local(2026, 12, 9, 8, 59);
  const runner = fakeRunner(), sent = [];
  const s = new Schedules({ dataDir: path.join(tmp, 'a'), runner, store: { sessionInfo: async () => ({ cwd: tmp }) }, notifier: { notice: n => sent.push(n) }, now: () => t, tickEvery: 0 });
  assert.throws(() => s.set(null, { prompt: '', cwd: tmp, when: { kind: 'daily', time: '09:00' } }), /prompt/);
  assert.throws(() => s.set(null, { prompt: 'x', cwd: path.join(tmp, 'nope'), when: { kind: 'daily', time: '09:00' } }), /does not exist/);
  assert.throws(() => s.set(null, { prompt: 'x', cwd: tmp, when: { kind: 'daily', time: '9am' } }), /HH:MM/);
  const one = s.set(null, { prompt: 'run the tests and tell me what failed', cwd: tmp, when: { kind: 'daily', time: '09:00' }, chat: 'continue', mode: 'acceptEdits' });
  assert.equal(one.name, 'run the tests and tell me what failed');
  assert.equal(one.nextRun, local(2026, 12, 9, 9, 0));
  await s.tick();
  assert.equal(runner.sent.length, 0, 'not yet');
  t = local(2026, 12, 9, 9, 0, 20);
  await s.tick();
  assert.equal(runner.sent.length, 1);
  assert.equal(runner.sent[0].mode, 'acceptEdits');
  assert.ok(s.view()[0].running);
  runner.emit('result', { runId: 'run1' }, { text: '2 tests failed: auth and billing', isError: false, costUsd: 0.12 });
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /run the tests/);
  assert.match(sent[0].body, /2 tests failed/);
  assert.match(sent[0].url, /#\/s\/00000001-/);
  const after = s.view()[0];
  assert.equal(after.history[0].ok, true);
  assert.equal(after.nextRun, local(2026, 12, 10, 9, 0));
  // the next day it continues the same chat
  t = local(2026, 12, 10, 9, 1);
  await s.tick();
  assert.equal(runner.sent[1].sessionId, '00000001-0000-4000-8000-000000000000');
  // kept on disk
  assert.equal(new Schedules({ dataDir: path.join(tmp, 'a'), runner: fakeRunner(), now: () => t, tickEvery: 0 }).view()[0].chat, 'continue');
});

test('the spending cap refuses it (noted and alerted); a run missed by hours is skipped; once turns itself off', async () => {
  let t = local(2026, 12, 9, 12, 0);
  const runner = fakeRunner(), sent = [];
  const s = new Schedules({ dataDir: path.join(tmp, 'b'), runner, notifier: { notice: n => sent.push(n) }, now: () => t, tickEvery: 0 });
  const a = s.set(null, { name: 'Report', prompt: 'x', cwd: tmp, when: { kind: 'once', at: new Date(t + 60e3).toISOString() } });
  runner.block = 'Daily spending cap reached';
  t += 61e3;
  await s.tick();
  const v = s.view().find(x => x.id === a.id);
  assert.equal(v.history[0].ok, false);
  assert.match(v.history[0].error, /spending cap/);
  assert.match(sent[0].title, /didn't run/);
  assert.equal(v.enabled, false, 'a one-off is done');
  runner.block = null;
  // missed by more than 3 hours (laptop asleep): skipped, next one planned
  const b = s.set(null, { prompt: 'y', cwd: tmp, when: { kind: 'hours', every: 1 } });
  t = b.nextRun + 4 * 3600e3;
  await s.tick();
  const vb = s.view().find(x => x.id === b.id);
  assert.equal(runner.sent.length, 0);
  assert.match(vb.history[0].error, /missed/);
  assert.ok(vb.nextRun > t);
  // a run that ends without a result (crash) is reported as failed
  await s.run(b.id);
  runner.emit('run', { runId: 'run1', sessionId: 'x', status: 'exited', lastError: 'boom' });
  assert.equal(s.view().find(x => x.id === b.id).history[0].error, 'boom');
  assert.deepEqual(s.remove(a.id), { ok: true });
  assert.equal(s.view().length, 1);
  s.stop();
});
