// Following one chat as it happens: what Handoff's own run says, and the chat's transcript as it grows
// (so chats open in Claude Desktop or a terminal can be followed too). Used by the web app's and the
// API's live streams. onEvent gets each new message (store.normalize's shape), once.
import fsp from 'node:fs/promises';
import { tailFile, normalize } from './store.js';

// from: a byte offset in the transcript to start at (default: its end, so only what's new). -> stop()
export function followSession({ store, runner }, id, from, onEvent) {
  const seen = new Set();
  const send = o => {
    for (const e of normalize(o)) {
      const k = e.uuid ? `${e.uuid}:${e.kind}:${e.id || e.toolUseId || ''}:${(e.text || '').length}` : null;
      if (k) { if (seen.has(k)) continue; seen.add(k); if (seen.size > 5000) seen.clear(); }
      onEvent(e);
    }
  };
  const onRunnerMsg = (sid, msg) => { if (sid === id) send(msg); };
  runner.on('message', onRunnerMsg);
  // a brand-new session has no transcript yet: look for it every second until it appears
  let stop = null, waiter = null, closed = false, attaching = false;
  const attach = async () => {
    if (attaching || stop || closed) return;
    attaching = true;
    try {
      const file = await store.sessionFile(id);
      if (!file || closed) return;
      if (!Number.isFinite(from)) from = (await fsp.stat(file)).size;
      if (closed) return;
      stop = tailFile(file, from, o => send(o));
      clearInterval(waiter); waiter = null;
    } catch { /* not there yet */ } finally { attaching = false; }
  };
  waiter = setInterval(attach, 1000);
  attach();
  return () => { closed = true; stop?.(); clearInterval(waiter); runner.off('message', onRunnerMsg); };
}
