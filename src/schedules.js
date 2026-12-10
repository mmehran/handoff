// Scheduled prompts: "every morning at 9, run the tests and tell me what failed". Each schedule starts
// a Handoff run in a project folder (a new chat each time, or the same chat continued) and, when Claude
// has finished, sends its last reply to WhatsApp and phones. Kept in data/schedules.json.
//
// When: daily at a time on chosen weekdays, every N hours, or once at a date and time (laptop's local
// time). A run missed while the laptop was off or asleep is made up once if it is less than
// MAKE_UP_MS late; older ones are skipped. The daily spending cap (guard.js) refuses the run, which is
// noted and alerted rather than retried.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { httpErr, PERMISSION_MODES } from './runner.js';

const MAX = 30, HISTORY = 20, MAKE_UP_MS = 3 * 3600e3, TURN_LIMIT_MS = 6 * 3600e3;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

// The next time after `from` (ms) this schedule is due, or null (a "once" that has passed)
export function nextRun(when, from) {
  if (when.kind === 'once') { const t = Date.parse(when.at); return t > from ? t : null; }
  if (when.kind === 'hours') {
    const step = when.every * 3600e3, start = Date.parse(when.start) || from;
    if (start > from) return start;
    return start + (Math.floor((from - start) / step) + 1) * step;
  }
  const [hh, mm] = when.time.split(':').map(Number);
  const days = when.days?.length ? when.days : [0, 1, 2, 3, 4, 5, 6];
  const d = new Date(from);
  for (let i = 0; i <= 8; i++) {
    const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, hh, mm, 0, 0);
    if (c.getTime() > from && days.includes(c.getDay())) return c.getTime();
  }
  return null;
}

export function describeWhen(w) {
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  if (w.kind === 'once') return `once, ${new Date(w.at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}`;
  if (w.kind === 'hours') return w.every === 1 ? 'every hour' : `every ${w.every} hours`;
  const days = w.days?.length ? [...w.days].sort() : [0, 1, 2, 3, 4, 5, 6];
  const which = days.length === 7 ? 'every day' : days.join() === '1,2,3,4,5' ? 'weekdays' : days.join() === '0,6' ? 'weekends' : days.map(d => names[d]).join(', ');
  return `${which} at ${w.time}`;
}

function checkWhen(w) {
  if (!w || typeof w !== 'object') throw httpErr(400, 'when is missing');
  if (w.kind === 'daily') {
    if (!TIME.test(String(w.time))) throw httpErr(400, 'time must be HH:MM');
    const days = Array.isArray(w.days) ? [...new Set(w.days.map(Number))].filter(d => d >= 0 && d <= 6) : [];
    if (Array.isArray(w.days) && !days.length) throw httpErr(400, 'pick at least one day');
    return { kind: 'daily', time: w.time, days: days.length ? days.sort() : [0, 1, 2, 3, 4, 5, 6] };
  }
  if (w.kind === 'hours') {
    const every = Number(w.every);
    if (!Number.isInteger(every) || every < 1 || every > 24) throw httpErr(400, 'every must be 1 to 24 hours');
    return { kind: 'hours', every, start: w.start && Date.parse(w.start) ? new Date(Date.parse(w.start)).toISOString() : undefined };
  }
  if (w.kind === 'once') {
    const t = Date.parse(w.at);
    if (!t) throw httpErr(400, 'pick a date and time');
    return { kind: 'once', at: new Date(t).toISOString() };
  }
  throw httpErr(400, 'when.kind must be daily, hours or once');
}

export class Schedules {
  constructor({ dataDir, runner, store, notifier, log = () => {}, now = Date.now, tickEvery = 30e3 }) {
    Object.assign(this, { runner, store, notifier, log, now });
    this.file = path.join(dataDir, 'schedules.json');
    this.list = [];
    try { this.list = JSON.parse(fs.readFileSync(this.file, 'utf8')).filter(s => s && s.id) || []; } catch { /* none yet */ }
    this.waiting = new Map(); // runId -> { id, startedAt, sessionId }
    this.onResult = (run, r) => this.finished(run, r);
    this.onRun = r => { if (r.status === 'exited' && this.waiting.has(r.runId)) this.finished({ runId: r.runId, sessionId: r.sessionId }, { isError: true, text: r.lastError || 'Claude stopped before finishing' }); };
    runner.on('result', this.onResult);
    runner.on('run', this.onRun);
    if (tickEvery) { this.timer = setInterval(() => this.tick().catch(e => log(`[schedules] ${e.message}`)), tickEvery); this.timer.unref?.(); }
    for (const s of this.list) if (s.enabled && !s.nextRun) s.nextRun = nextRun(s.when, this.now());
  }

  save() {
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.list, null, 2)); }
    catch (e) { this.log(`[schedules] could not save: ${e.message}`); }
  }

  view() {
    return this.list.map(s => ({ ...s, whenText: describeWhen(s.when), running: [...this.waiting.values()].some(w => w.id === s.id) }));
  }

  get(id) {
    const s = this.list.find(x => x.id === id);
    if (!s) throw httpErr(404, 'no such schedule');
    return s;
  }

  // create (no id) or change one; -> the schedule
  set(id, b) {
    const s = id ? this.get(id) : null;
    if (!s && this.list.length >= MAX) throw httpErr(400, `at most ${MAX} schedules`);
    const next = { ...(s || { id: crypto.randomBytes(6).toString('hex'), created: new Date(this.now()).toISOString(), history: [], enabled: true, notify: true, chat: 'new' }) };
    if (b.name !== undefined) next.name = String(b.name).trim().slice(0, 80);
    if (b.prompt !== undefined) next.prompt = String(b.prompt).slice(0, 20_000);
    if (b.cwd !== undefined) next.cwd = String(b.cwd).trim();
    if (b.when !== undefined) next.when = checkWhen(b.when);
    if (b.mode !== undefined) { if (b.mode && !PERMISSION_MODES.includes(b.mode)) throw httpErr(400, 'unknown mode'); next.mode = b.mode || undefined; }
    if (b.model !== undefined) next.model = String(b.model || '').slice(0, 80) || undefined;
    if (b.effort !== undefined) next.effort = String(b.effort || '').slice(0, 20) || undefined;
    if (b.chat !== undefined) { if (!['new', 'continue'].includes(b.chat)) throw httpErr(400, 'chat must be new or continue'); next.chat = b.chat; }
    if (b.notify !== undefined) next.notify = !!b.notify;
    if (b.enabled !== undefined) next.enabled = !!b.enabled;
    if (!next.prompt?.trim()) throw httpErr(400, 'write the prompt to run');
    if (!next.cwd) throw httpErr(400, 'pick the project folder');
    if (!next.when) throw httpErr(400, 'pick when it runs');
    if (!fs.existsSync(next.cwd) || !fs.statSync(next.cwd).isDirectory()) throw httpErr(400, 'that project folder does not exist');
    if (!next.name) next.name = next.prompt.trim().split('\n')[0].slice(0, 60);
    if (b.chat === 'new' || (b.cwd !== undefined && s && b.cwd !== s.cwd)) next.sessionId = undefined;
    next.nextRun = next.enabled ? nextRun(next.when, this.now()) : null;
    if (next.when.kind === 'once' && next.enabled && !next.nextRun) throw httpErr(400, 'that time has passed');
    if (s) Object.assign(s, next); else this.list.push(next);
    this.save();
    return this.view().find(x => x.id === next.id);
  }

  remove(id) {
    this.get(id);
    this.list = this.list.filter(s => s.id !== id);
    this.save();
    return { ok: true };
  }

  async tick() {
    const t = this.now();
    for (const s of this.list) {
      if (!s.enabled || !s.nextRun || s.nextRun > t) continue;
      const late = t - s.nextRun;
      s.nextRun = nextRun(s.when, Math.max(t, s.nextRun));
      if (s.when.kind === 'once' && !s.nextRun) s.enabled = false;
      if (late > MAKE_UP_MS) { this.note(s, { ok: false, skipped: true, error: 'missed: the laptop was off or asleep' }); continue; }
      await this.run(s.id).catch(() => {});
    }
  }

  // start it now; -> { sessionId, runId }
  async run(id) {
    const s = this.get(id);
    if ([...this.waiting.values()].some(w => w.id === id)) throw httpErr(409, 'it is already running');
    let sessionId = s.chat === 'continue' ? s.sessionId : undefined;
    if (sessionId) {
      const run = this.runner.bySession(sessionId);
      const info = run ? null : await this.store?.sessionInfo(sessionId).catch(() => null);
      if (run && !this.runner.isIdle(run)) return this.fail(s, 'Claude was still busy in that chat');
      if (!run && info?.live) return this.fail(s, 'the chat is open on the laptop, so it was left alone');
      if (!run && !info) sessionId = undefined; // gone: start a new one
    }
    let r;
    try { r = await this.runner.send({ sessionId, cwd: s.cwd, text: s.prompt, mode: s.mode, model: s.model || undefined, effort: s.effort || undefined }); }
    catch (e) { return this.fail(s, e.message); }
    s.sessionId = r.sessionId;
    s.lastRun = new Date(this.now()).toISOString();
    this.waiting.set(r.runId, { id, startedAt: this.now(), sessionId: r.sessionId });
    this.save();
    this.log(`[schedules] "${s.name}" started (${r.sessionId.slice(0, 8)})`);
    // a turn that never ends (waiting for an approval nobody gives) is let go after a while
    const timer = setTimeout(() => { if (this.waiting.delete(r.runId)) this.note(s, { ok: false, sessionId: r.sessionId, error: 'still not finished after 6 hours' }); }, TURN_LIMIT_MS);
    timer.unref?.();
    return r;
  }

  fail(s, error) {
    s.lastRun = new Date(this.now()).toISOString();
    this.note(s, { ok: false, error });
    if (s.notify) this.notifier?.notice({ title: `⏰ ${s.name}: didn't run`, body: error, url: '/#/schedules', tag: `schedule-${s.id}` });
    throw httpErr(409, error);
  }

  finished(run, r) {
    const w = this.waiting.get(run.runId);
    if (!w) return;
    this.waiting.delete(run.runId);
    const s = this.list.find(x => x.id === w.id);
    if (!s) return;
    const text = String(r.text || '').trim();
    this.note(s, { ok: !r.isError, sessionId: w.sessionId, error: r.isError ? text.slice(0, 300) : undefined, summary: r.isError ? undefined : text.slice(0, 300), costUsd: r.costUsd });
    if (s.notify) {
      const body = text.length > 1500 ? text.slice(0, 1500) + '…' : text || '(no reply text)';
      this.notifier?.notice({ title: r.isError ? `⏰ ${s.name}: failed` : `⏰ ${s.name}`, body, url: `/#/s/${w.sessionId}`, tag: `schedule-${s.id}` });
    }
  }

  note(s, entry) {
    s.history = [{ at: new Date(this.now()).toISOString(), ...entry }, ...(s.history || [])].slice(0, HISTORY);
    this.save();
  }

  stop() {
    clearInterval(this.timer);
    this.runner.off('result', this.onResult);
    this.runner.off('run', this.onRun);
  }
}
