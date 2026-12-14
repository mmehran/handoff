#!/usr/bin/env node
// Handoff's PermissionRequest hook for Claude Code: lets you answer a permission dialog from a
// Claude Desktop or terminal chat on your phone. Added to ~/.claude/settings.json from Handoff's
// Laptop page (or removed there); see docs/laptop.md.
//
// Claude Code runs it just before showing a permission dialog, with the request on stdin. It asks
// the Handoff server on this computer (address and secret in the data/hook.json given as the first
// argument) and waits. With an answer it prints the decision; otherwise (Handoff not running,
// "off", you're at the laptop, no answer in time, anything unexpected) it prints nothing and the
// laptop shows its dialog as usual. It never allows anything by itself.
import fs from 'node:fs';
import http from 'node:http';

// Claude Code started by Handoff asks through Handoff already
if (process.env.HANDOFF_RUN) process.exit(0);

const quit = () => process.exit(0);
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { input += d; if (input.length > 4e6) quit(); });
process.stdin.on('end', () => {
  let req, ep;
  try { req = JSON.parse(input); ep = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); } catch { return quit(); }
  if (!ep || !Number.isInteger(ep.port) || typeof ep.token !== 'string') return quit();
  const body = JSON.stringify({
    session_id: req.session_id, cwd: req.cwd, tool_name: req.tool_name, tool_input: req.tool_input,
    permission_mode: req.permission_mode, transcript_path: req.transcript_path
  });
  const r = http.request({
    host: '127.0.0.1', port: ep.port, path: '/api/hook/permission', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Handoff': '1', 'X-Hook-Token': ep.token },
    timeout: 595e3
  }, res => {
    let out = '';
    res.setEncoding('utf8');
    res.on('data', d => { out += d; });
    res.on('end', () => {
      try {
        const d = JSON.parse(out).decision;
        if (res.statusCode === 200 && d && (d.behavior === 'allow' || d.behavior === 'deny')) {
          const decision = d.behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: String(d.message || 'Denied from your phone') };
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
        }
      } catch { /* no decision */ }
      quit();
    });
  });
  r.on('timeout', () => { r.destroy(); quit(); });
  r.on('error', quit);
  r.end(body);
});
