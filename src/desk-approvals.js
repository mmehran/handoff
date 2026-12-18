// Approving Claude Desktop and terminal chats from your phone.
//
// Claude Code runs a PermissionRequest hook just before it would show a permission dialog. Handoff's
// hook (scripts/permission-hook.js, added to ~/.claude/settings.json from the Laptop page) asks this
// server, which decides whether the question goes to your phone:
//   off     never: the laptop shows its dialog as usual
//   away    when nobody has touched the laptop for a few minutes (or it is locked)
//   always  every time, until you touch the laptop
// A question sent to the phone is listed with Handoff's own approvals: the chat, the approval sheet,
// the notification's Allow / Deny buttons and WhatsApp "yes"/"no" all answer it. If you come back to
// the laptop (a key press or mouse move), or nobody answers in time, the hook lets go and the laptop
// shows its own dialog, so nothing is ever decided without you.
//
// The hook reaches the server on 127.0.0.1 with a secret from data/hook.json (readable by you only).
// Handoff's own runs are skipped (they carry HANDOFF_RUN and already ask through Handoff).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const DESK_MODES = ['off', 'away', 'always'];
const AWAY_CHOICES = [1, 2, 3, 5, 10, 15, 30];
const HOOK_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'permission-hook.js');
const HOOK_TIMEOUT_S = 600; // Claude Code's own limit for a hook; the server lets go a little before
const fwd = p => p.replace(/\\/g, '/');
const err = (status, message) => Object.assign(new Error(message), { status });

export class DeskApprovals {
  // idle(): ms since the laptop was last touched, or null if unknown
  constructor({ dataDir, claudeHome, runner, idle = async () => null, log = () => {}, nodePath = process.execPath, pollMs = 4000, waitMs = 9 * 60e3 }) {
    Object.assign(this, { runner, idle, log, nodePath, pollMs, waitMs });
    this.file = path.join(dataDir, 'desk-approvals.json');
    this.endpointFile = path.join(dataDir, 'hook.json');
    this.settingsFile = path.join(claudeHome, 'settings.json');
    let s = {};
    try { s = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { /* first run */ }
    this.settings = { mode: DESK_MODES.includes(s.mode) ? s.mode : 'away', awayMinutes: AWAY_CHOICES.includes(s.awayMinutes) ? s.awayMinutes : 3 };
    this.waiting = new Map(); // permission id -> { since }
    this.poll = null;
    this.token = null;
  }

  save() {
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.settings, null, 2)); }
    catch (e) { this.log(`[desk] couldn't save: ${e.message}`); }
  }

  // Where the hook finds us: written when the server is listening. The secret stays the same across
  // restarts (it is in this file only), so an installed hook keeps working.
  listening(port) {
    let old = {};
    try { old = JSON.parse(fs.readFileSync(this.endpointFile, 'utf8')) || {}; } catch { /* first run */ }
    this.token = typeof old.token === 'string' && old.token.length >= 32 ? old.token : crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(path.dirname(this.endpointFile), { recursive: true });
      fs.writeFileSync(this.endpointFile, JSON.stringify({ port, token: this.token }), { mode: 0o600 });
      try { fs.chmodSync(this.endpointFile, 0o600); } catch { /* Windows */ }
    } catch (e) { this.log(`[desk] couldn't write ${this.endpointFile}: ${e.message}`); }
  }

  tokenOk(given) {
    if (!this.token || typeof given !== 'string') return false;
    const a = Buffer.from(given), b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  set({ mode, awayMinutes } = {}) {
    if (mode !== undefined) {
      if (!DESK_MODES.includes(mode)) throw err(400, `mode must be one of ${DESK_MODES.join(', ')}`);
      this.settings.mode = mode;
    }
    if (awayMinutes !== undefined) {
      if (!AWAY_CHOICES.includes(Number(awayMinutes))) throw err(400, `away time must be one of ${AWAY_CHOICES.join(', ')} minutes`);
      this.settings.awayMinutes = Number(awayMinutes);
    }
    this.save();
    if (this.settings.mode === 'off') for (const id of [...this.waiting.keys()]) this.runner.release(id);
    return this.view();
  }

  view() {
    return { ...this.settings, awayChoices: AWAY_CHOICES, installed: this.installed(), waiting: this.waiting.size, settingsFile: this.settingsFile };
  }

  // ---------- the hook in ~/.claude/settings.json ----------
  command() { return `"${fwd(this.nodePath)}" "${fwd(HOOK_SCRIPT)}" "${fwd(this.endpointFile)}"`; }
  readSettings() {
    try { return JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')) || {}; }
    catch (e) { if (e.code === 'ENOENT') return {}; throw err(409, `${this.settingsFile} isn't valid JSON, so Handoff won't change it: ${e.message}`); }
  }
  isOurs(h) { return h?.type === 'command' && /permission-hook\.js/.test(String(h.command || '')); }
  installed() {
    try { return (this.readSettings().hooks?.PermissionRequest || []).some(g => (g.hooks || []).some(h => this.isOurs(h))); }
    catch { return false; }
  }
  writeSettings(s) {
    fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true });
    const backup = this.settingsFile + '.handoff-backup';
    if (fs.existsSync(this.settingsFile) && !fs.existsSync(backup)) fs.copyFileSync(this.settingsFile, backup);
    const tmp = this.settingsFile + '.handoff-tmp';
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n');
    fs.renameSync(tmp, this.settingsFile);
  }
  // add (or refresh) Handoff's hook; everything else in the file is kept
  install() {
    const s = this.readSettings();
    s.hooks ||= {};
    const groups = (s.hooks.PermissionRequest || []).map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !this.isOurs(h)) })).filter(g => g.hooks.length);
    groups.push({ matcher: '*', hooks: [{ type: 'command', command: this.command(), timeout: HOOK_TIMEOUT_S }] });
    s.hooks.PermissionRequest = groups;
    this.writeSettings(s);
    this.log('[desk] permission hook added to Claude Code settings');
    return this.view();
  }
  uninstall() {
    const s = this.readSettings();
    if (!s.hooks?.PermissionRequest) return this.view();
    const groups = s.hooks.PermissionRequest.map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !this.isOurs(h)) })).filter(g => g.hooks.length);
    if (groups.length) s.hooks.PermissionRequest = groups; else delete s.hooks.PermissionRequest;
    if (!Object.keys(s.hooks).length) delete s.hooks;
    this.writeSettings(s);
    this.log('[desk] permission hook removed from Claude Code settings');
    return this.view();
  }

  // ---------- one question from the hook ----------
  // Resolves to {behavior: 'allow'|'deny', message?} or null (the laptop asks as usual). onGone gets
  // a function to call if the hook goes away before an answer.
  async ask(input, onGone, { test = false } = {}) {
    const tool = String(input?.tool_name || '');
    const mode = this.settings.mode;
    // a multiple-choice question is answered on the laptop: a hook can't carry the answer back
    if (!tool || tool === 'AskUserQuestion' || !input.session_id) return null;
    if (!test && mode === 'off') return null;
    // a test (Laptop page → Send a test) always goes to the phone and waits, whoever is at the laptop
    const idle = test ? null : await this.idle();
    if (!test && mode === 'away' && !(idle !== null && idle >= this.settings.awayMinutes * 60e3)) return null;
    let text = '';
    try { text = JSON.stringify(input.tool_input ?? {}, null, 1); } catch { /* odd input */ }
    const pub = { sessionId: String(input.session_id), cwd: String(input.cwd || ''), tool, input: text.slice(0, 6000), ...(test ? { test: true } : {}) };
    if (tool === 'ExitPlanMode') pub.plan = String(input.tool_input?.plan || '').slice(0, 20000);
    return new Promise(resolve => {
      const id = this.runner.addExternal(pub, answer => {
        this.waiting.delete(id);
        if (!this.waiting.size) this.stopPoll();
        resolve(answer ? { behavior: answer.allow ? 'allow' : 'deny', ...(answer.allow ? {} : { message: answer.message }) } : null);
      }, this.waitMs);
      // the last touch before this question: anything later means you're back at the laptop
      this.waiting.set(id, { lastTouch: idle === null ? null : Date.now() - idle });
      this.startPoll();
      onGone?.(() => this.runner.release(id));
      this.log(`[desk] ${tool} in ${pub.sessionId.slice(0, 8)} sent to your phone`);
    });
  }

  // Laptop page → Send a test: a made-up request that waits for your answer on the phone (nothing runs)
  test(sessionId = '00000000-0000-4000-8000-000000000000', cwd = '') {
    const input = { session_id: sessionId, cwd, tool_name: 'Bash', tool_input: { command: 'echo "hello from Handoff"', description: 'A test from the Laptop page: nothing runs, whatever you answer' } };
    return this.ask(input, null, { test: true }).then(d => {
      this.log(`[desk] test answered: ${d ? d.behavior : 'no answer in time'}`);
      return d;
    });
  }

  startPoll() {
    if (this.poll || !this.pollMs) return;
    const tick = async () => {
      if (!this.waiting.size) return this.stopPoll();
      const idle = await this.idle();
      if (idle !== null) {
        const touched = Date.now() - idle;
        for (const [id, w] of this.waiting) {
          if (w.lastTouch !== null && touched > w.lastTouch + 1500) { this.log('[desk] you are back at the laptop: it asks there'); this.runner.release(id); }
        }
      }
      if (this.poll) { this.poll = setTimeout(tick, this.pollMs); this.poll.unref?.(); }
    };
    this.poll = setTimeout(tick, this.pollMs);
    this.poll.unref?.();
  }
  stopPoll() { clearTimeout(this.poll); this.poll = null; }
  stop() { this.stopPoll(); for (const id of [...this.waiting.keys()]) this.runner.release(id); }
}
