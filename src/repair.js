// Self-repair: notices when the tunnel or the WhatsApp sender stops working, fixes what it can, and
// tells you on the channel that still works.
//  - Tunnel (named Cloudflare tunnel): its watchdog in tunnel.js already restarts cloudflared; this
//    hears about it. Back after more than a minute: "Handoff was unreachable for 4 min, the tunnel was
//    restarted, it's back" (WhatsApp and phones: both go out from the laptop, not through the tunnel).
//    Still down after 10 minutes: said once.
//  - WhatsApp sender (the handoff-whatsapp Docker container): stopped, or running but cut off from
//    WhatsApp for 2 minutes -> start or restart the container (and start Docker Desktop if Docker
//    itself isn't running), trying again after 5, 15 and 60 minutes. Working again -> said on WhatsApp.
//    Unlinked (the phone logged it out) can't be fixed by a restart: a phone notification says to scan
//    the QR again. Every repair is listed on the Laptop page (data/repairs.json keeps the last 30).
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

const WA_AFTER = 2 * 60e3;              // a sender problem this old gets fixed
const WA_RETRY = [5, 15, 60].map(m => m * 60e3);
const TUNNEL_SAY_AFTER = 60e3;          // shorter outages aren't worth a message
const TUNNEL_STILL_DOWN = 10 * 60e3;
const HISTORY = 30;
const mins = ms => { const m = Math.max(1, Math.round(ms / 60e3)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const DOCKER_DESKTOP = process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe') : null;

function run(cmd, args, timeout = 60e3) {
  return new Promise((resolve, reject) => execFile(cmd, args, { windowsHide: true, timeout }, (e, out, err) => e ? reject(Object.assign(e, { stderr: String(err || '') })) : resolve(String(out).trim())));
}

export class Repairs {
  constructor({ dataDir, notifier, cfg, log = () => {}, now = () => Date.now(), exec = run, tickEvery = 30e3, container = 'handoff-whatsapp', dockerDesktop = DOCKER_DESKTOP, startApp = p => spawn(p, [], { detached: true, stdio: 'ignore', windowsHide: true }).unref() }) {
    Object.assign(this, { notifier, cfg, log, now, exec, container, dockerDesktop, startApp });
    this.file = path.join(dataDir, 'repairs.json');
    let s = {};
    try { s = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { /* first run */ }
    this.enabled = s.enabled !== false;
    this.history = Array.isArray(s.history) ? s.history.slice(0, HISTORY) : [];
    this.wa = { since: 0, tries: 0, nextTry: 0, fixed: false, toldUnlinked: false, toldStuck: false };
    this.tunnel = { since: 0, why: '', restarts: 0, toldDown: false };
    // only a sender on this computer is ours to restart
    this.localSender = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(cfg?.notify?.url || '');
    this.timer = tickEvery && notifier?.on ? setInterval(() => this.tick().catch(e => this.log(`[repair] ${e.message}`)), tickEvery) : null;
    this.timer?.unref?.();
  }

  save() {
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify({ enabled: this.enabled, history: this.history }, null, 2)); }
    catch (e) { this.log(`[repair] couldn't save: ${e.message}`); }
  }
  note(what, text, ok = true) {
    this.history.unshift({ at: this.now(), what, text, ok });
    this.history.length = Math.min(this.history.length, HISTORY);
    this.save();
    this.log(`[repair] ${what}: ${text}`);
  }
  set({ enabled }) { if (enabled !== undefined) { this.enabled = !!enabled; this.save(); } return this.view(); }
  view() {
    return {
      enabled: this.enabled, history: this.history.slice(0, 10),
      whatsapp: this.notifier?.on ? { problem: this.notifier.problem || null, since: this.wa.since || null, tries: this.wa.tries, canRestart: this.localSender } : null,
      tunnel: this.tunnel.since ? { down: true, since: this.tunnel.since, why: this.tunnel.why } : { down: false }
    };
  }
  stop() { clearInterval(this.timer); }

  // ---------- the tunnel ----------
  // from startNamedTunnel's watchdog: {type: 'trouble'|'restart', why} and {type: 'recovered'}
  tunnelEvent(e) {
    const t = this.now(), tn = this.tunnel;
    if (e.type === 'trouble' || e.type === 'restart') {
      if (!tn.since) Object.assign(tn, { since: t, why: e.why || '', restarts: 0, toldDown: false });
      if (e.type === 'restart') { tn.restarts++; tn.why = e.why || tn.why; }
      if (this.enabled && !tn.toldDown && t - tn.since >= TUNNEL_STILL_DOWN) {
        tn.toldDown = true;
        this.notifier?.notice({ title: '🔧 Handoff is unreachable', body: `For ${mins(t - tn.since)} now (${tn.why || 'no connection'}). The tunnel has been restarted ${tn.restarts} time${tn.restarts === 1 ? '' : 's'}; still trying.`, tag: 'repair-tunnel' });
      }
      return;
    }
    if (e.type === 'recovered' && tn.since) {
      const down = t - tn.since;
      if (tn.restarts || down >= TUNNEL_SAY_AFTER) {
        this.note('tunnel', `unreachable for ${mins(down)}${tn.why ? ` (${tn.why})` : ''}; ${tn.restarts ? `restarted the tunnel${tn.restarts > 1 ? ` ${tn.restarts} times` : ''}` : 'it reconnected by itself'}; back now`);
        if (this.enabled && down >= TUNNEL_SAY_AFTER) this.notifier?.notice({ title: '🔧 Handoff is reachable again', body: `It was unreachable for ${mins(down)}${tn.why ? ` (${tn.why})` : ''}. ${tn.restarts ? 'The tunnel was restarted.' : 'It reconnected by itself.'}`, tag: 'repair-tunnel' });
      }
      Object.assign(tn, { since: 0, why: '', restarts: 0, toldDown: false });
    }
  }

  // ---------- the WhatsApp sender ----------
  async tick() {
    if (!this.notifier?.on) return;
    const p = this.notifier.problem, t = this.now(), wa = this.wa;
    if (!p) {
      if (wa.since && wa.fixed) {
        this.note('whatsapp', `working again after ${mins(t - wa.since)}`);
        this.notifier.notice({ title: '🔧 WhatsApp alerts are working again', body: `They were down for ${mins(t - wa.since)}; the sender was restarted.`, tag: 'repair-whatsapp' });
      }
      Object.assign(wa, { since: 0, tries: 0, nextTry: 0, fixed: false, toldUnlinked: false, toldStuck: false });
      return;
    }
    wa.since ||= t;
    if (p === 'unlinked') {
      if (!wa.toldUnlinked && this.enabled) {
        wa.toldUnlinked = true;
        this.note('whatsapp', 'the sending phone is unlinked: scan the QR again', false);
        this.notifier.notice({ title: '⚠️ WhatsApp alerts stopped', body: `The sending phone was logged out. Open ${this.cfg.notify.url}/qr on the laptop and scan it again. A restart can't fix this.`, tag: 'repair-whatsapp' });
      }
      return;
    }
    if (!this.enabled || !this.localSender || t - wa.since < WA_AFTER || t < wa.nextTry) return;
    if (wa.tries >= WA_RETRY.length) {
      if (!wa.toldStuck) {
        wa.toldStuck = true;
        this.notifier.notice({ title: "⚠️ WhatsApp alerts are still down", body: `Down for ${mins(t - wa.since)}; restarting the sender didn't help. Look at it on the laptop (docker logs ${this.container}).`, tag: 'repair-whatsapp' });
      }
      return;
    }
    wa.nextTry = t + WA_RETRY[wa.tries];
    wa.tries++;
    await this.fixSender(p);
  }

  async fixSender(problem) {
    let state = '';
    try { state = await this.exec('docker', ['inspect', '-f', '{{.State.Status}}', this.container], 20e3); }
    catch (e) {
      const msg = `${e.stderr || ''} ${e.message || ''}`;
      if (e.code === 'ENOENT') return this.note('whatsapp', 'the sender is down and Docker isn\'t installed here, so it can\'t be restarted', false);
      if (/no such (object|container)/i.test(msg)) return this.note('whatsapp', `the sender is down and there is no container "${this.container}" to start`, false);
      // Docker itself isn't running: start Docker Desktop; the container comes back with it (restart: unless-stopped)
      if (this.dockerDesktop && fs.existsSync(this.dockerDesktop)) {
        try { this.startApp(this.dockerDesktop); this.wa.fixed = true; return this.note('whatsapp', 'Docker wasn\'t running: started Docker Desktop'); }
        catch (x) { return this.note('whatsapp', `Docker isn't running and couldn't be started: ${x.message}`, false); }
      }
      return this.note('whatsapp', `Docker isn't answering: ${msg.trim().split('\n')[0].slice(0, 160)}`, false);
    }
    const verb = state === 'running' ? 'restart' : 'start';
    try {
      await this.exec('docker', [verb, this.container]);
      this.wa.fixed = true;
      this.note('whatsapp', `${problem === 'offline' ? 'the sender couldn\'t reach WhatsApp' : 'the sender wasn\'t running'}: ${verb === 'restart' ? 'restarted' : 'started'} it`);
    } catch (e) { this.note('whatsapp', `couldn't ${verb} the sender: ${(e.stderr || e.message || '').trim().split('\n')[0].slice(0, 160)}`, false); }
  }
}
