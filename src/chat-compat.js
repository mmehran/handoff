// What the OpenAI-compatible (/chat/completions) and Anthropic-compatible (/messages) endpoints share:
// turning a chat app's whole conversation into one Handoff turn.
//
// Which session a request continues:
//   - a session given (X-Handoff-Session or metadata.handoff_session): that one, or "new";
//   - otherwise by its last assistant message: Handoff remembers a hash of every reply it gave and
//     the session it came from, so a client that resends the whole history continues that session
//     with just the new message. Anything else (an edited or regenerated chat) starts a new session,
//     with the earlier messages put into its first prompt. The system prompt doesn't count (it often
//     changes every time), and becomes `system` on a new session.
// A request repeated while its turn is still going (an SDK retries one that seems to hang) joins
// that turn instead of sending the prompt again.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import { ACTIVE } from './turns.js';
import { UUID_RE } from './store.js';

const FILE = path.join(DATA_DIR, 'api-conversations.json');
const KEEP = 2000;
export const hash = s => crypto.createHash('sha256').update(String(s).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 32);

export function chatCompat(api) {
  const { turns } = api;
  // reply hash -> session, and each session's latest reply hash
  let conv = { replies: {}, latest: {} };
  try { conv = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* none yet */ }
  let writeTimer = null;
  const save = () => {
    if (writeTimer) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      const ids = Object.keys(conv.replies);
      if (ids.length > KEEP) for (const h of ids.slice(0, ids.length - KEEP)) delete conv.replies[h];
      try { fs.writeFileSync(FILE, JSON.stringify(conv), { mode: 0o600 }); } catch { /* kept in memory */ }
    }, 1000);
    writeTimer.unref?.();
  };
  const remember = (keyId, sessionId, reply) => {
    if (!sessionId || !reply) return;
    const h = hash(reply);
    conv.replies[h] = { sessionId, keyId, at: Date.now() };
    conv.latest[sessionId] = h;
    save();
  };
  const recent = new Map(); // repeats of a request -> the turn already answering it

  // every text block of the turn
  const answerOf = t => (t.messages.length ? t.messages.join('\n\n') : t.text) || '';

  // convo: [{ role: 'user'|'assistant', text, images, files }], ending with the user's new message.
  // opts: { system, model, effort, sessionSpec, project, schema, language, length, check() }
  // -> the turn (new, or the one already answering this same request)
  async function begin(ctx, convo, opts) {
    const k = ctx.key;
    const now = convo[convo.length - 1];
    const lastAssistant = [...convo].reverse().find(m => m.role === 'assistant');
    const sessionSpec = opts.sessionSpec || '';
    const repeatKey = `${k.id}:${hash([opts.style || '', sessionSpec, lastAssistant ? hash(lastAssistant.text) : '', now.text, now.images.length, now.files.length].join('|'))}`;
    const prev = recent.get(repeatKey);
    if (prev && Date.now() - prev.at < 30 * 60e3) {
      const t = await prev.turn.catch(() => null); // it may still be starting
      if (t && (ACTIVE.has(t.status) || Date.now() - t.endedAt < 60e3)) return t;
    }
    // noted before anything is awaited, so a repeat arriving while this one starts joins it
    const starting = start();
    starting.catch(() => {});
    recent.set(repeatKey, { at: Date.now(), turn: starting });
    if (recent.size > 1000) recent.delete(recent.keys().next().value);
    let t;
    try { t = await starting; } catch (e) { recent.delete(repeatKey); throw e; }
    const off = turns.listen(t, ev => { if (ev.event === 'done') { off(); remember(k.id, t.save ? t.sessionId : null, answerOf(t)); } });
    if (!ACTIVE.has(t.status)) { off(); if (t.status === 'done') remember(k.id, t.sessionId, answerOf(t)); }
    return t;

    async function start() {
      let target, history = '';
      if (sessionSpec && sessionSpec !== 'new') {
        if (!UUID_RE.test(sessionSpec)) throw opts.err(400, 'invalid_session', 'X-Handoff-Session is a session id, or "new".');
        target = await api.targets.sessionTarget(k, sessionSpec);
      } else {
        const known = !sessionSpec && lastAssistant ? conv.replies[hash(lastAssistant.text)] : null;
        if (known && known.keyId === k.id && conv.latest[known.sessionId] === hash(lastAssistant.text)) {
          try { target = await api.targets.sessionTarget(k, known.sessionId); } catch { target = null; }
        }
        if (!target) {
          target = await api.targets.newTarget(k, { project: opts.project });
          const earlier = convo.slice(0, -1);
          if (earlier.length) history = 'Earlier in this conversation:\n\n' + earlier.map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`).join('\n\n') + '\n\nNow:\n';
        }
      }
      const body = {
        prompt: history + now.text, images: now.images, files: now.files.length ? now.files : undefined,
        model: opts.model, effort: opts.effort, language: opts.language || undefined, length: opts.length || undefined
      };
      if (target.kind === 'new') {
        if (opts.system) body.system = opts.system;
        if (opts.schema) body.schema = opts.schema;
      }
      return api.startTurn(await api.prepare(ctx, body, { target }));
    }
  }

  return { begin, answerOf };
}
