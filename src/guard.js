// Spending and limit alerts.
//  - Plan limits: when the 5-hour or weekly window (as Claude Code reports it) passes the alert level
//    (80% by default), or runs out, say so on WhatsApp and on phones. Once per window and level.
//  - Daily spending cap (off unless set): today's estimated cost, read from the transcripts (all of
//    Claude Code on this computer, at API prices). At the cap, Handoff's own runs are paused: new prompts
//    and scheduled prompts are refused until midnight or until the cap is raised. Sessions open in
//    Claude Desktop or a terminal keep going; they aren't Handoff's to stop.
// Settings and what was already said live in data/guard.json.
import fs from 'node:fs';
import path from 'node:path';

const WINDOWS = { five_hour: '5-hour limit', seven_day: 'Weekly limit', seven_day_opus: 'Weekly Opus limit', seven_day_sonnet: 'Weekly Sonnet limit' };
const LEVELS = [50, 60, 70, 75, 80, 85, 90, 95];
const dayKey = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const money = n => `$${(Math.round(n * 100) / 100).toFixed(2)}`;

export class Guard {
  constructor({ dataDir, usage, limits, notifier, log = () => {}, now = () => Date.now(), checkEvery = 120e3 }) {
    this.file = path.join(dataDir, 'guard.json');
    Object.assign(this, { usage, limits, notifier, log, now });
    let s = {};
    try { s = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { /* first run */ }
    this.settings = { limitAlerts: s.settings?.limitAlerts !== false, level: LEVELS.includes(s.settings?.level) ? s.settings.level : 80, capUsd: Number(s.settings?.capUsd) > 0 ? Number(s.settings.capUsd) : null };
    this.said = s.said && typeof s.said === 'object' ? s.said : {}; // window -> "resetsAt:level" already alerted
    this.capDay = s.capDay || '';  // the day the cap alert was sent
    this.today = { day: '', cost: 0, at: 0 };
    this.timer = checkEvery ? setInterval(() => this.refreshCost().catch(() => {}), checkEvery) : null;
    this.timer?.unref?.();
  }

  save() {
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify({ settings: this.settings, said: this.said, capDay: this.capDay }, null, 2)); }
    catch (e) { this.log(`[guard] couldn't save: ${e.message}`); }
  }

  set({ limitAlerts, level, capUsd } = {}) {
    if (limitAlerts !== undefined) this.settings.limitAlerts = !!limitAlerts;
    if (level !== undefined) {
      if (!LEVELS.includes(Number(level))) throw Object.assign(new Error(`alert level must be one of ${LEVELS.join(', ')}`), { status: 400 });
      this.settings.level = Number(level);
    }
    if (capUsd !== undefined) {
      const n = capUsd === null || capUsd === '' ? null : Number(capUsd);
      if (n !== null && !(n > 0 && n <= 100000)) throw Object.assign(new Error('the cap is a number of dollars above 0, or empty for none'), { status: 400 });
      this.settings.capUsd = n;
      if (n === null || this.today.cost < n) this.capDay = ''; // raised or removed: it can alert again
    }
    this.save();
    return this.view();
  }

  // Claude Code reported its limits (after a turn of ours or a "Check now")
  onLimits() {
    if (!this.settings.limitAlerts) return;
    const v = this.limits.view(this.now());
    for (const [name, w] of Object.entries(v.windows || {})) {
      if (w.reset || typeof w.utilization !== 'number') continue;
      const pct = Math.round(w.utilization * 100);
      const out = pct >= 100 || w.status === 'rejected';
      const level = out ? 100 : pct >= this.settings.level ? this.settings.level : 0;
      if (!level) continue;
      const key = `${w.resetsAt || 0}:${level}`;
      if (this.said[name] === key || (this.said[name] === `${w.resetsAt || 0}:100`)) continue;
      this.said[name] = key;
      this.save();
      const label = WINDOWS[name] || name.replace(/_/g, ' ');
      const when = w.resetsAt ? new Date(w.resetsAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      this.notifier?.notice({
        title: out ? `🛑 ${label} reached` : `📊 ${label}: ${pct}% used`,
        body: [out ? 'Claude will stop answering until it resets.' : `Past your ${this.settings.level}% alert level.`, when && `Resets ${when}.`].filter(Boolean).join(' '),
        url: '/#/usage', tag: `limit:${name}`
      });
      this.log(`[guard] ${label} at ${pct}%: alert sent`);
    }
  }

  async refreshCost() {
    if (!this.usage) return this.today;
    const r = await this.usage.report({ days: 1, now: this.now() });
    this.today = { day: dayKey(this.now()), cost: Number(r?.totals?.today?.cost) || 0, at: this.now() };
    this.checkCap();
    return this.today;
  }

  checkCap() {
    const cap = this.settings.capUsd, day = dayKey(this.now());
    if (!cap || this.today.day !== day || this.today.cost < cap || this.capDay === day) return;
    this.capDay = day;
    this.save();
    this.notifier?.notice({
      title: '💸 Daily spending cap reached',
      body: `About ${money(this.today.cost)} today (cap ${money(cap)}). Handoff's own runs are paused until midnight or until you raise the cap; sessions open on the laptop keep going.`,
      url: '/#/usage', tag: 'cap'
    });
    this.log(`[guard] spending cap reached (${money(this.today.cost)} of ${money(cap)})`);
  }

  // For runner.gate: a reason to refuse a new prompt, or null. Uses the last count (at most a couple of
  // minutes old); a new day starts from nothing until it is counted again.
  blocked() {
    const cap = this.settings.capUsd;
    if (!cap || this.today.day !== dayKey(this.now()) || this.today.cost < cap) return null;
    return `Daily spending cap reached: about ${money(this.today.cost)} today, cap ${money(cap)}. Raise it on the Usage page, or wait until midnight.`;
  }

  view() {
    const day = dayKey(this.now());
    return { ...this.settings, levels: LEVELS, today: this.today.day === day ? this.today.cost : null, countedAt: this.today.at || null, paused: !!this.blocked() };
  }

  stop() { clearInterval(this.timer); }
}
