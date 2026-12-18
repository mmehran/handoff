// What every part of Handoff shares, whichever parts are turned on (see services.js):
// Claude Code's history (store), the processes Handoff runs (runner), alerts (notifier: WhatsApp and
// phone push), the audit log, and answering Claude's questions.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA_DIR, ENV_FILE } from './config.js';
import { Store } from './store.js';
import { Runner, httpErr } from './runner.js';
import { injectMessage } from './inbox.js';
import { Notifier, buildAnswer } from './notify.js';
import { FileBrowser } from './files.js';
import { rotate } from './logfile.js';
import { SearchIndex } from './search.js';
import { PushService } from './push.js';
import { Activity } from './activity.js';
import { FolderPicker } from './folders.js';
import { needsHttp } from './services.js';
import { KeyStore } from './apikeys.js';
import { Usage, Limits } from './usage.js';
import { Guard } from './guard.js';
import { ContextWindows } from './context.js';
import { Schedules } from './schedules.js';
import { Team, who } from './team.js';
import { PromptQueue } from './queue.js';
import { Laptop } from './laptop.js';
import { DeskApprovals } from './desk-approvals.js';
import { Repairs } from './repair.js';
import { SessionMeta, Shares, toMarkdown } from './organise.js';
import { projectName } from './store.js';

export function createCore(cfg, { claudePath, log = console.log } = {}) {
  const store = new Store(cfg);
  const runner = new Runner(cfg, claudePath);
  store.runAsk = id => runner.askOf(id); // questions our own runs are waiting on
  // 'whatsapp': the WhatsApp sender started or stopped being able to send
  const events = new EventEmitter();
  // something reachable from outside (the web app) can start Claude; WhatsApp on its own only
  // talks to sessions already open on the computer
  const canStart = needsHttp(cfg);

  const auditFile = path.join(DATA_DIR, 'audit.log');
  let auditWrites = 0;
  const audit = (ip, action, { text, ...detail } = {}) => {
    if (text !== undefined && cfg.auditText) detail.text = text;
    const by = who.getStore(); // a teammate's request (team.js): say who
    if (by && !detail.by) detail.by = by.name;
    if (auditWrites++ % 200 === 0) rotate(auditFile); // past 5 MB: audit.log.1, so it can't grow forever
    fs.appendFile(auditFile, JSON.stringify({ t: new Date().toISOString(), ip, action, ...detail }) + '\n', () => {});
  };

  // Phone push notifications: each device opts in from the web app (menu -> Phone notifications),
  // so they come with the web app
  const push = cfg.web && cfg.push ? new PushService({
    dataDir: DATA_DIR, log,
    contact: cfg.pushContact || (cfg.publicHostname ? `https://${cfg.publicHostname}` : 'mailto:handoff@example.com')
  }) : null;

  // Alerts (approval needed / question / waiting / finished / error) to WhatsApp and to phones.
  // Without the web app there is nothing to open, so WhatsApp messages carry no links.
  const notifier = new Notifier(cfg.web ? cfg : { ...cfg, publicHostname: '' }, {
    push,
    store, runner, log,
    // replies typed on WhatsApp take the same path as taps in the web UI
    onAnswer: (sessionId, pick) => answerQuestion(sessionId, pick, 'whatsapp'),
    onApproval: (permId, allow) => runner.decide(permId, { allow, message: 'Denied from WhatsApp' }),
    onLinkChange: s => events.emit('whatsapp', s),
    prefsFile: path.join(DATA_DIR, 'notify.json') // projects and chats muted from the web app
  }).start();

  // Answer a pending AskUserQuestion. `picks` are option numbers (as shown in the UI and on
  // WhatsApp); `text` is a free-text answer. Delivered like any other prompt: straight into a
  // session running on the computer, or into our own process.
  async function answerQuestion(id, { picks = [], text = '', perQuestion = null }, ip) {
    const q = await store.pendingQuestion(id);
    if (!q) throw httpErr(409, 'That question is no longer open.');
    const { chosen, free, prompt, answers } = buildAnswer(q, { picks, text, perQuestion });

    const run = runner.bySession(id);
    const info = run ? null : await store.sessionInfo(id);
    const live = !run && info?.live;
    let delivered;
    if (run && runner.answerAsk(id, answers)) delivered = 'answered'; // our own run: the real answer to the question
    else if (live) {
      // A session open in Claude Desktop or a terminal: its picker can't be answered from outside, so
      // the answer goes in marked "now", which ends the waiting turn (closing the picker) and is
      // Claude's next message.
      await injectMessage(cfg.claudeHome, live, prompt, { priority: 'now' });
      delivered = 'live';
    } else if (run) { runner.writeUser(run, prompt); delivered = 'remote'; }
    else if (canStart) { await runner.send({ sessionId: id, cwd: info?.cwd, text: prompt }); delivered = 'remote'; }
    else throw httpErr(409, 'That session is no longer running on the computer.');
    audit(ip, 'answer', { sessionId: id, toolUseId: q.toolUseId, picks, text: (free || chosen.join(' · ')).slice(0, 200) });
    // (a WhatsApp reply gets its own confirmation from the notifier, so don't send a second one)
    notifier.answered(id, ip === 'whatsapp' ? '' : chosen.join(' · ') || free);
    events.emit('question_answered', { sessionId: id, toolUseId: q.toolUseId, answered: chosen });
    return { ok: true, answered: chosen, delivered, queuedBehindPicker: false };
  }

  // Files and Changes tabs. Never shown: Handoff's own secrets, Claude Code's login, the session inbox tokens.
  const files = new FileBrowser({
    deny: [ENV_FILE, DATA_DIR, path.join(cfg.claudeHome, '.credentials.json'), path.join(cfg.claudeHome, 'sessions')],
    allowedRoots: cfg.allowedRoots
  });
  const activity = new Activity(store);
  const folderPicker = new FolderPicker({ allowedRoots: cfg.allowedRoots });

  // Search across chats (on by default). Built in the background shortly after start and topped up
  // before every search; only kept when something can ask for it.
  const search = cfg.search && canStart ? new SearchIndex({ store, dir: path.join(DATA_DIR, 'search'), log }) : null;
  let searchTimer = null;
  if (search) {
    searchTimer = setTimeout(() => search.update()
      .then(n => n && log(`[search] index up to date (${n} chat${n === 1 ? '' : 's'} added or updated)`))
      .catch(e => log(`[search] ${e.message}`)), 15e3);
    searchTimer.unref?.();
  }

  // API keys (and what is remembered about their use); the web app manages them too
  const keys = new KeyStore({ cfg });

  // Chained prompts: each queued step goes to the chat when Claude has finished the one before, the
  // way a typed message would (straight into a laptop session, or to our own process)
  const queue = new PromptQueue({
    store, runner, dataDir: DATA_DIR, log,
    deliver: async (sessionId, step) => {
      const run = runner.bySession(sessionId);
      const info = await store.sessionInfo(sessionId);
      const live = !run && info?.live;
      if (live) return injectMessage(cfg.claudeHome, live, step.text);
      if (!run && !canStart) throw httpErr(409, 'that session is no longer running on the computer');
      // a running chat keeps its own mode and model; one that has to be started uses the step's
      await runner.send({ sessionId, cwd: run?.cwd || info?.cwd, text: step.text, mode: run?.mode || step.mode, model: run ? undefined : step.model, effort: run ? undefined : step.effort });
    }
  });
  notifier.moreQueued = id => queue.pending(id) > 0 && !queue.view(id).paused;

  // Laptop status, and keeping it awake (off / while Claude works / always). "Working": any session
  // Handoff runs, or one open on the computer, is busy or waiting for you.
  const laptop = new Laptop({
    dataDir: DATA_DIR, log,
    isWorking: async () => runner.list().some(r => r.status !== 'idle') || (await store.liveSessions()).some(l => l.status !== 'idle')
  });

  // permission dialogs of Claude Desktop and terminal chats, answered on the phone (through a hook)
  const desk = new DeskApprovals({ dataDir: DATA_DIR, claudeHome: cfg.claudeHome, runner, idle: cfg.deskIdle || (() => laptop.idleMs()), log, ...(cfg.deskTiming || {}) });

  // titles, pins, tags and archive; read-only share links (the web app and the API both use them)
  const meta = new SessionMeta({ dataDir: DATA_DIR });
  const shares = new Shares({ dataDir: DATA_DIR });
  // a chat as Markdown: export, print, what a share link shows
  const chatMarkdown = async (id, tools = false) => {
    const info = await store.sessionInfo(id);
    if (!info) throw Object.assign(new Error('session not found'), { status: 404 });
    const t = await store.readTranscript(id, null, 64 * 1024 * 1024, { full: true });
    const title = meta.get(id)?.title || info.title;
    return { title, project: projectName(info.cwd || ''), markdown: toMarkdown({ title, project: projectName(info.cwd || ''), events: t?.events || [], tools }) };
  };
  // every alert (approval, question, waiting, done, error), before mutes and quiet hours: for the API's
  // event stream and account-wide webhooks
  const lastAlert = new Map(); // the same alert told twice within a few seconds (a run reports its end more than once): once
  notifier.onAlert = (kind, sessionId, d) => {
    const k = `${sessionId}:${kind}:${d.permission?.id || ''}:${String(d.detail || '').slice(0, 200)}`, t = Date.now();
    if (t - (lastAlert.get(k) || 0) < 10e3) return;
    lastAlert.set(k, t);
    if (lastAlert.size > 500) for (const [x, at] of lastAlert) if (t - at > 60e3) lastAlert.delete(x);
    events.emit('alert', { kind, sessionId, ...d, at: t });
  };

  // self-repair: the WhatsApp sender restarted when it's down, tunnel outages and repairs reported
  const repairs = new Repairs({ dataDir: DATA_DIR, notifier, cfg, log, tickEvery: cfg.web || cfg.notify?.enabled ? 30e3 : 0 });

  // Usage page: tokens and cost from the transcripts, and the plan's limits as Claude Code reports them
  // on every run Handoff drives
  const usage = new Usage({ store, dataDir: DATA_DIR, log });
  const limits = new Limits({ dataDir: DATA_DIR });
  // each model's context window, as Claude Code reports it at the end of our turns
  const contextWindows = new ContextWindows({ dataDir: DATA_DIR });
  runner.on('context_window', (model, w) => contextWindows.learn(model, w));
  // limit alerts and the daily spending cap (pauses Handoff's own runs)
  const guard = new Guard({ dataDir: DATA_DIR, usage: cfg.web ? usage : null, limits, notifier, log, checkEvery: cfg.web ? 120e3 : 0 });
  runner.on('rate_limit', info => { limits.update(info); guard.onLimits(); });
  runner.gate = () => guard.blocked();
  // scheduled prompts ("every morning at 9: run the tests"), the reply sent to WhatsApp and phones
  const team = new Team({ dataDir: DATA_DIR });
  const schedules = new Schedules({ dataDir: DATA_DIR, runner, store, notifier, log, tickEvery: cfg.web ? 30e3 : 0 });
  let costSoon = null; // a turn of ours finished: count today's cost again shortly (it may have crossed the cap)
  runner.on('result', () => { clearTimeout(costSoon); costSoon = setTimeout(() => guard.refreshCost().catch(() => {}), 5e3); costSoon.unref?.(); });
  // the first count reads every transcript (can take half a minute): do it before anyone asks
  const usageTimer = cfg.web ? setTimeout(() => usage.update().then(() => guard.refreshCost()).catch(e => log(`[usage] ${e.message}`)), 30e3) : null;
  usageTimer?.unref?.();

  const stop = () => { clearTimeout(searchTimer); clearTimeout(usageTimer); clearTimeout(costSoon); guard.stop(); schedules.stop(); queue.stop(); desk.stop(); repairs.stop(); laptop.stop(); runner.shutdown(); notifier.stop(); keys.flush(); };
  return { cfg, store, runner, push, notifier, events, audit, answerQuestion, files, activity, folderPicker, search, keys, usage, limits, guard, contextWindows, schedules, team, queue, laptop, desk, repairs, meta, shares, chatMarkdown, stop, log };
}
