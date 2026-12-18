// An OpenAI-compatible endpoint: POST /api/v1/chat/completions (and GET /api/v1/models, in api.js),
// so chat apps and the OpenAI SDKs work with base URL https://<host>/api/v1 and a Handoff key.
//
// Which session a request continues, and repeated requests: see chat-compat.js (shared with /messages).
//
// Replies: without streaming, headers go out after 20 s and spaces follow every 15 s (spaces before
// JSON are still JSON), so Cloudflare doesn't cut a long answer; with streaming, chunks then [DONE],
// keep-alives as SSE comments only. Claude's steps go out as reasoning_content.
import { ACTIVE } from './turns.js';
import { apiErr, sendError } from './api-util.js';
import { chatCompat } from './chat-compat.js';
const EFFORT = { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
const oaiErr = (status, code, message, param) => apiErr(status, code, message, { type: status === 401 ? 'authentication_error' : 'invalid_request_error', param: param || null });

// message content (a string, or parts) -> { text, images, files }
function partsOf(content, role) {
  if (typeof content === 'string') return { text: content, images: [], files: [] };
  if (!Array.isArray(content)) return { text: '', images: [], files: [] };
  const out = { text: '', images: [], files: [] };
  for (const p of content) {
    if (p?.type === 'text' || p?.type === 'input_text') out.text += (out.text ? '\n' : '') + String(p.text || '');
    else if (p?.type === 'image_url' && role === 'user') {
      const url = String(p.image_url?.url || p.image_url || '');
      const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(url);
      if (!m) throw oaiErr(400, 'image_url_not_data', 'Images must be data: URLs; Handoff doesn\'t fetch addresses.', 'messages');
      out.images.push({ media_type: m[1].toLowerCase(), data: m[2] });
    } else if (p?.type === 'file' && role === 'user') {
      const f = p.file || {};
      out.files.push({ name: String(f.filename || 'file'), data: String(f.file_data || '').replace(/^data:[^;,]*;base64,/, '') });
    } else if (p?.type === 'input_audio') throw oaiErr(400, 'audio_not_supported', 'Audio isn\'t supported yet: send text.', 'messages');
  }
  return out;
}

export function addOpenAI(api) {
  const { route, turns } = api;
  const compat = api.chatCompat ||= chatCompat(api);

  route('POST', '/chat/completions', 'chat', async (req, res, ctx) => {
    const b = await api.readBody(req, 72 * 1024 * 1024);
    if ((Array.isArray(b.tools) && b.tools.length) || (Array.isArray(b.functions) && b.functions.length)) {
      throw oaiErr(400, 'tools_not_supported', 'Function calling isn\'t supported: Claude Code uses its own tools on the computer.', 'tools');
    }
    if (b.n != null && Number(b.n) !== 1) throw oaiErr(400, 'n_not_supported', 'Only one answer per request (n: 1).', 'n');
    const messages = Array.isArray(b.messages) ? b.messages : [];
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'user') throw oaiErr(400, 'invalid_messages', '"messages" must end with a user message.', 'messages');
    if (b.reasoning_effort && !EFFORT[b.reasoning_effort]) throw oaiErr(400, 'invalid_effort', `reasoning_effort is one of ${Object.keys(EFFORT).join(', ')}.`, 'reasoning_effort');
    const meta = b.metadata && typeof b.metadata === 'object' ? b.metadata : {};
    const hdr = name => String(req.headers[name] || '').trim();
    const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => partsOf(m.content, m.role).text).filter(Boolean).join('\n\n');
    const convo = messages.filter(m => m.role === 'user' || m.role === 'assistant').map(m => ({ role: m.role, ...partsOf(m.content, m.role) }));
    const rf = b.response_format;
    const t = await compat.begin(ctx, convo, {
      style: 'openai', err: oaiErr, system, model: b.model, effort: b.reasoning_effort ? EFFORT[b.reasoning_effort] : undefined,
      sessionSpec: hdr('x-handoff-session') || meta.handoff_session || '', project: hdr('x-handoff-project') || meta.handoff_project || '',
      schema: rf?.type === 'json_schema' && rf.json_schema?.schema ? rf.json_schema.schema : undefined,
      language: hdr('x-handoff-language') || meta.handoff_language, length: hdr('x-handoff-length') || meta.handoff_length
    });
    return reply(req, res, ctx, t, b);
  });

  // every text block of the turn, the same with or without streaming
  const answerOf = compat.answerOf;
  const created = t => Math.floor(t.createdAt / 1000);
  const usageOf = t => {
    const u = t.usage || {};
    const prompt = (u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0);
    return { prompt_tokens: prompt, completion_tokens: u.outputTokens || 0, total_tokens: prompt + (u.outputTokens || 0) };
  };
  const extra = t => ({ handoff: { turnId: t.id, sessionId: t.save ? t.sessionId : null, status: t.status, costUsd: t.usage?.costUsd ?? null, warnings: t.warnings, error: t.error, webUrl: api.webUrl(t.sessionId) } });
  const modelOf = (t, b) => t.model || b.model || 'default';

  async function reply(req, res, ctx, t, b) {
    if (b.stream) return stream(req, res, t, b);
    // a short wait with nothing sent, so quick answers and early errors get a normal reply
    await turns.wait(t, 20e3);
    if (!ACTIVE.has(t.status) && t.status === 'error' && !t.messages.length) {
      return sendError(res, oaiErr(t.error?.code === 'claude_limit' ? 429 : 502, t.error?.code || 'claude_error', t.error?.message || 'Claude stopped with an error.'));
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store, no-transform', 'Content-Encoding': 'identity' });
    // spaces before the JSON keep the connection alive (they are valid JSON whitespace)
    const ka = setInterval(() => res.write(' '), 15e3);
    req.on('close', () => clearInterval(ka));
    await turns.wait(t, 4 * 3600e3);
    clearInterval(ka);
    const content = t.status === 'error' ? `⚠️ ${t.error?.message || 'Claude stopped with an error.'}${answerOf(t) ? '\n\n' + answerOf(t) : ''}` : answerOf(t);
    res.end(JSON.stringify({
      id: `chatcmpl-${t.id}`, object: 'chat.completion', created: created(t), model: modelOf(t, b),
      choices: [{ index: 0, message: { role: 'assistant', content, ...(t.json ? { parsed: t.json } : {}) }, finish_reason: t.status === 'interrupted' ? 'length' : 'stop' }],
      usage: usageOf(t), ...extra(t)
    }));
  }

  function stream(req, res, t, b) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store, no-transform', 'Content-Encoding': 'identity', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write(`:${' '.repeat(2048)}\n\n`); // a comment, to push the first bytes through any proxy buffer
    const base = { id: `chatcmpl-${t.id}`, object: 'chat.completion.chunk', created: created(t), model: modelOf(t, b) };
    const chunk = (delta, finish = null, more = {}) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }], ...more })}\n\n`);
    chunk({ role: 'assistant', content: '' });
    let pieces = false, blocks = 0, ka = null, off = () => {};
    const onEvent = ev => {
      if (ev.event === 'text') { chunk({ content: (pieces || !blocks ? '' : '\n\n') + ev.data.text }); pieces = true; }
      else if (ev.event === 'message') {
        // the block is complete: if it came in pieces it's been sent; otherwise send it whole
        if (!pieces) chunk({ content: (blocks ? '\n\n' : '') + ev.data.text });
        pieces = false; blocks++;
      } else if (ev.event === 'tool') chunk({ reasoning_content: `• ${ev.data.tool}${ev.data.summary ? ': ' + ev.data.summary : ''}\n` });
      else if (ev.event === 'approval') chunk({ reasoning_content: `Waiting for your approval on your phone: ${ev.data.tool}${ev.data.input ? ' ' + String(ev.data.input).replace(/\s+/g, ' ').slice(0, 120) : ''}\n` });
      else if (ev.event === 'done' || ev.event === 'error') {
        if (t.status === 'error') chunk({ content: `${blocks ? '\n\n' : ''}⚠️ ${t.error?.message || 'Claude stopped with an error.'}` });
        chunk({}, t.status === 'interrupted' ? 'length' : 'stop', extra(t));
        if (b.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: usageOf(t) })}\n\n`);
        res.write('data: [DONE]\n\n');
        clearInterval(ka); off(); res.end();
      }
    };
    for (const ev of t.events) onEvent(ev);
    if (res.writableEnded) return;
    ka = setInterval(() => res.write(': keep-alive\n\n'), 15e3);
    off = turns.listen(t, onEvent);
    req.on('close', () => { clearInterval(ka); off(); });
  }
}
