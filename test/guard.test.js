// Limit alerts (once per window and level) and the daily spending cap (pauses Handoff's own runs).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Guard } from '../src/guard.js';
import { Limits } from '../src/usage.js';
import { Runner } from '../src/runner.js';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-guard-')));
const now = Date.parse('2026-12-10T10:00:00Z');
const s = Math.floor(now / 1000);

function setup(name, cost = 0) {
  const dataDir = path.join(tmp, name);
  const limits = new Limits({ dataDir });
  const sent = [];
  const notifier = { notice: n => sent.push(n) };
  const usage = { report: async () => ({ totals: { today: { cost } } }) };
  const guard = new Guard({ dataDir, usage, limits, notifier, now: () => now, checkEvery: 0 });
  return { dataDir, limits, guard, sent, setCost: c => { cost = c; usage.report = async () => ({ totals: { today: { cost } } }); } };
}
const report = (five, week, extra = {}) => ({ status: 'allowed', unifiedWindows: { five_hour: { utilization: five, resetsAt: s + 3600, ...extra }, seven_day: { utilization: week, resetsAt: s + 86400 * 3 } } });

test('a limit past the alert level is said once per window; running out is said too', () => {
  const { limits, guard, sent } = setup('a');
  limits.update(report(0.5, 0.2), now); guard.onLimits();
  assert.equal(sent.length, 0, 'below 80%: nothing');
  limits.update(report(0.82, 0.2), now); guard.onLimits();
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /5-hour limit: 82% used/);
  assert.match(sent[0].body, /Resets/);
  limits.update(report(0.9, 0.2), now); guard.onLimits();
  assert.equal(sent.length, 1, 'same window, same level: not again');
  limits.update(report(1, 0.85, { status: 'rejected' }), now); guard.onLimits();
  assert.equal(sent.length, 3, 'ran out, and the weekly one passed 80%');
  assert.match(sent[1].title, /5-hour limit reached/);
  assert.match(sent[2].title, /Weekly limit: 85% used/);
  // a new 5-hour window can alert again
  limits.update({ unifiedWindows: { five_hour: { utilization: 0.81, resetsAt: s + 7200 } } }, now); guard.onLimits();
  assert.equal(sent.length, 4);
});

test('the alert level and switch are kept; off means no alerts', () => {
  const { dataDir, limits, guard, sent } = setup('b');
  guard.set({ level: 90 });
  assert.throws(() => guard.set({ level: 33 }), /alert level/);
  limits.update(report(0.85, 0), now); guard.onLimits();
  assert.equal(sent.length, 0, 'under the 90% level');
  guard.set({ limitAlerts: false });
  limits.update(report(0.95, 0), now); guard.onLimits();
  assert.equal(sent.length, 0);
  const again = new Guard({ dataDir, limits, now: () => now, checkEvery: 0 });
  assert.equal(again.view().level, 90);
  assert.equal(again.view().limitAlerts, false);
});

test('the daily cap: alerts once, and new prompts to Handoff\'s own runs are refused', async () => {
  const { guard, sent, setCost } = setup('c', 3);
  assert.equal(guard.blocked(), null, 'no cap: never blocked');
  guard.set({ capUsd: 5 });
  await guard.refreshCost();
  assert.equal(guard.blocked(), null);
  setCost(5.4);
  await guard.refreshCost();
  assert.match(guard.blocked(), /Daily spending cap reached: about \$5\.40 today, cap \$5\.00/);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /spending cap/);
  await guard.refreshCost();
  assert.equal(sent.length, 1, 'once a day');
  assert.ok(guard.view().paused);

  const runner = new Runner({ defaultPermissionMode: 'default', permissionTimeoutMinutes: 1, claudeHome: tmp }, 'nope');
  runner.gate = () => guard.blocked();
  await assert.rejects(runner.send({ cwd: tmp, text: 'hi' }), e => e.status === 429 && /spending cap/.test(e.message));
  guard.set({ capUsd: 10 });
  assert.equal(guard.blocked(), null, 'raised: running again');
  assert.throws(() => guard.set({ capUsd: -1 }), /above 0/);
  guard.set({ capUsd: null });
  assert.equal(guard.view().capUsd, null);
  runner.shutdown();
});
