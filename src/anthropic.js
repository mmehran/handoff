// An Anthropic-compatible endpoint: POST /api/v1/messages (and GET /api/v1/models in both shapes),
// so the official Anthropic SDKs and apps built on the Messages API work with Handoff:
//
//   client = anthropic.Anthropic(base_url="https://<host>/api", api_key="hk_…")
//   client.messages.create(model="sonnet", max_tokens=1024, messages=[{"role": "user", "content": "Hi"}])
//
// The SDK adds /v1/messages to the base URL, and sends the key as x-api-key (Handoff takes it).
// Requests, replies, streaming events and errors are in the Messages API's shapes. Claude Code
// answers on your computer, so:
//   - which session a request continues, and repeats: as for /chat/completions (chat-compat.js);
//     X-Handoff-Session / X-Handoff-Project or metadata.handoff_session / handoff_project pick one;
//   - `max_tokens`, `temperature`, `top_p`, `top_k` and `stop_sequences` are taken and ignored
//     (Claude Code decides); `tools` (your own) are refused: Claude Code uses its own tools;
//   - images and PDFs as base64 blocks; text documents; image or document URLs are refused;
//   - with `thinking` on, Claude's steps (the tools it runs) come back as a thinking block;
//   - an answer that waits for your approval on your phone just takes longer.
import { ACTIVE } from './turns.js';
import { apiErr } from './api-util.js';
import { chatCompat } from './chat-compat.js';

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
// Anthropic's error types, by HTTP status
export const ERROR_TYPE = { 400: 'invalid_request_error', 401: 'authentication_error', 402: 'billing_error', 403: 'permission_error', 404: 'not_found_error', 405: 'invalid_request_error', 409: 'invalid_request_error', 413: 'request_too_large', 415: 'invalid_request_error', 429: 'rate_limit_error', 501: 'api_error', 502: 'api_error', 503: 'overloaded_error', 529: 'overloaded_error' };
const err = (status, code, message) => apiErr(status, code, message);
// an error in the Messages API's shape: { type: "error", error: { type, message } }
export function sendAnthropicError(res, e) {
  const status = e.status || 500;
  if (e.retryAfter) res.setHeader('Retry-After', String(e.retryAfter));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ type: 'error', error: { type: ERROR_TYPE[status] || 'api_error', message: e.status ? e.message : 'internal error', ...(e.code ? { code: e.code } : {}) } }));
}

// a message's content (a string, or blocks) -> { text, images, files }
function blocksOf(content, role) {
  if (typeof content === 'string') return { text: content, images: [], files: [] };
  if (!Array.isArray(content)) throw err(400, 'invalid_messages', 'messages: each content is a string or a list of blocks.');
  const out = { text: '', images: [], files: [] };
  const add = t => { out.text += (out.text ? '\n' : '') + String(t || ''); };
  for (const b of content) {
    if (b?.type === 'text') add(b.text);
    else if (b?.type === 'thinking' || b?.type === 'redacted_thinking') continue; // our own earlier steps
    else if (role !== 'user') continue;
    else if (b?.type === 'image') {
      if (b.source?.type !== 'base64') throw err(400, 'image_not_base64', 'Images must be base64 blocks; Handoff doesn\'t fetch addresses.');
      out.images.push({ media_type: String(b.source.media_type || '').toLowerCase(), data: String(b.source.data || '') });
    } else if (b?.type === 'document') {
      const s = b.source || {};
      const name = String(b.title || (s.media_type === 'application/pdf' ? 'document.pdf' : 'document.txt')).replace(/[\\/]/g, '_');
      if (s.type === 'base64') out.files.push({ name: /\.\w+$/.test(name) ? name : `${name}.pdf`, data: String(s.data || '') });
      else if (s.type === 'text') out.files.push({ name: /\.\w+$/.test(name) ? name : `${name}.txt`, data: Buffer.from(String(s.data || '')).toString('base64') });
      else throw err(400, 'document_not_supported', 'Documents must be base64 or text blocks; Handoff doesn\'t fetch addresses.');
    } else if (b?.type === 'tool_result' || b?.type === 'tool_use') {
      throw err(400, 'tools_not_supported', 'Tool use isn\'t supported: Claude Code uses its own tools on the computer.');
    }
  }
  return out;
}

export function addAnthropic(api) {
  const { route, turns } = api;
  const compat = api.chatCompat ||= chatCompat(api);

  route('POST', '/messages', 'chat', async (req, res, ctx) => {
    const b = await api.readBody(req, 72 * 1024 * 1024);
    if (Array.isArray(b.tools) && b.tools.length) throw err(400, 'tools_not_supported', 'Your own tools aren\'t supported: Claude Code uses its own tools on the computer.');
    const messages = Array.isArray(b.messages) ? b.messages : [];
    if (!messages.length) throw err(400, 'invalid_messages', 'messages: at least one message is needed.');
    for (const m of messages) if (m?.role !== 'user' && m?.role !== 'assistant') throw err(400, 'invalid_messages', 'messages: each role is "user" or "assistant" (the system prompt goes in "system").');
    if (messages[messages.length - 1].role !== 'user') throw err(400, 'invalid_messages', 'messages must end with a user message (pre-filling the answer isn\'t supported).');
    const effort = b.output_config?.effort ?? b.effort;
    if (effort != null && !EFFORTS.has(effort)) throw err(400, 'invalid_effort', `effort is one of ${[...EFFORTS].join(', ')}.`);
    const system = typeof b.system === 'string' ? b.system : Array.isArray(b.system) ? b.system.filter(x => x?.type === 'text').map(x => x.text).join('\n\n') : '';
    const convo = messages.map(m => ({ role: m.role, ...blocksOf(m.content, m.role) }));
    const meta = b.metadata && typeof b.metadata === 'object' ? b.metadata : {};
    const hdr = name => String(req.headers[name] || '').trim();
    const t = await compat.begin(ctx, convo, {
      style: 'anthropic', err, system, model: b.model, effort: effort || undefined,
      sessionSpec: hdr('x-handoff-session') || meta.handoff_session || '', project: hdr('x-handoff-project') || meta.handoff_project || '',
      language: hdr('x-handoff-language') || meta.handoff_language, length: hdr('x-handoff-length') || meta.handoff_length
    });
    const thinking = !!b.thinking && b.thinking.type !== 'disabled';
    return b.stream ? stream(req, res, t, b, thinking) : reply(req, res, t, b, thinking);
  });

  // token counting needs the model's own tokenizer, which Handoff doesn't have
  route('POST', '/messages/count_tokens', 'chat', () => { throw err(501, 'not_supported', 'Counting tokens isn\'t supported through Handoff.'); });

  const usageOf = t => {
    const u = t.usage || {};
    return { input_tokens: u.inputTokens || 0, output_tokens: u.outputTokens || 0, cache_creation_input_tokens: u.cacheWriteTokens || 0, cache_read_input_tokens: u.cacheReadTokens || 0 };
  };
  const stopOf = t => (t.status === 'interrupted' ? 'max_tokens' : 'end_turn');
  const modelOf = (t, b) => t.model || b.model || 'default';
  const extra = t => ({ handoff: { turnId: t.id, sessionId: t.save ? t.sessionId : null, status: t.status, costUsd: t.usage?.costUsd ?? null, warnings: t.warnings, error: t.error, webUrl: api.webUrl(t.sessionId) } });
  const stepLine = ev => (ev.event === 'tool' ? `• ${ev.data.tool}${ev.data.summary ? ': ' + ev.data.summary : ''}\n`
    : ev.event === 'approval' ? `Waiting for your approval on your phone: ${ev.data.tool}${ev.data.input ? ' ' + String(ev.data.input).replace(/\s+/g, ' ').slice(0, 120) : ''}\n` : '');
  const failText = t => `⚠️ ${t.error?.message || 'Claude stopped with an error.'}`;

  async function reply(req, res, t, b, thinking) {
    // a short wait with nothing sent, so quick answers and early errors get a normal reply
    await turns.wait(t, 20e3);
    if (!ACTIVE.has(t.status) && t.status === 'error' && !t.messages.length) {
      return sendAnthropicError(res, err(t.error?.code === 'claude_limit' ? 429 : 502, t.error?.code || 'claude_error', t.error?.message || 'Claude stopped with an error.'));
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store, no-transform', 'Content-Encoding': 'identity' });
    // spaces before the JSON keep the connection alive (they are valid JSON whitespace)
    const ka = setInterval(() => res.write(' '), 15e3);
    req.on('close', () => clearInterval(ka));
    await turns.wait(t, 4 * 3600e3);
    clearInterval(ka);
    const content = [];
    if (thinking) {
      const steps = t.events.map(stepLine).join('');
      if (steps) content.push({ type: 'thinking', thinking: steps, signature: '' });
    }
    const texts = t.messages.length ? t.messages : t.text ? [t.text] : [];
    for (const text of texts) content.push({ type: 'text', text });
    if (t.status === 'error') content.push({ type: 'text', text: failText(t) });
    if (!content.some(c => c.type === 'text')) content.push({ type: 'text', text: '' });
    res.end(JSON.stringify({ id: `msg_${t.id}`, type: 'message', role: 'assistant', model: modelOf(t, b), content, stop_reason: stopOf(t), stop_sequence: null, usage: usageOf(t), ...extra(t) }));
  }

  // Messages API streaming: message_start, then content blocks (start, deltas, stop), message_delta
  // with the stop reason and usage, message_stop. Pings keep the connection alive.
  function stream(req, res, t, b, thinking) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store, no-transform', 'Content-Encoding': 'identity', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write(`:${' '.repeat(2048)}\n\n`); // a comment, to push the first bytes through any proxy buffer
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    send('message_start', { message: { id: `msg_${t.id}`, type: 'message', role: 'assistant', model: modelOf(t, b), content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
    let index = -1, open = null; // the block being written: 'text' or 'thinking'
    const openBlock = type => {
      if (open === type) return;
      closeBlock();
      index++; open = type;
      send('content_block_start', { index, content_block: type === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' } });
    };
    const closeBlock = () => {
      if (!open) return;
      if (open === 'thinking') send('content_block_delta', { index, delta: { type: 'signature_delta', signature: '' } });
      send('content_block_stop', { index });
      open = null;
    };
    const text = s => { openBlock('text'); send('content_block_delta', { index, delta: { type: 'text_delta', text: s } }); };
    let pieces = false, ka = null, off = () => {};
    const onEvent = ev => {
      if (ev.event === 'text') { if (!pieces) closeBlock(); text(ev.data.text); pieces = true; } // a new block of text starts a new text block
      else if (ev.event === 'message') {
        // the block is complete: if it came in pieces it's been sent; otherwise send it whole
        if (!pieces) { closeBlock(); text(ev.data.text); }
        pieces = false;
      } else if ((ev.event === 'tool' || ev.event === 'approval') && thinking) {
        openBlock('thinking');
        send('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: stepLine(ev) } });
      } else if (ev.event === 'done' || ev.event === 'error') {
        if (t.status === 'error') { closeBlock(); text(failText(t)); }
        if (index < 0) text('');
        closeBlock();
        send('message_delta', { delta: { stop_reason: stopOf(t), stop_sequence: null }, usage: usageOf(t), ...extra(t) });
        send('message_stop', {});
        clearInterval(ka); off(); res.end();
      }
    };
    for (const ev of t.events) onEvent(ev);
    if (res.writableEnded) return;
    ka = setInterval(() => send('ping', {}), 15e3);
    off = turns.listen(t, onEvent);
    req.on('close', () => { clearInterval(ka); off(); });
  }
}

// GET /models in both shapes at once: OpenAI's ({object, data: [{id, object, owned_by, created}]}) and
// Anthropic's ({data: [{type, id, display_name, created_at}], has_more, first_id, last_id}).
export function anthropicModelFields(list) {
  return {
    data: list.map(m => ({ ...m, type: 'model', display_name: m.name || m.id, created_at: '1970-01-01T00:00:00Z' })),
    has_more: false, first_id: list[0]?.id || null, last_id: list[list.length - 1]?.id || null
  };
}
