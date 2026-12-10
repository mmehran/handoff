// How big each model's context window is, learned from Claude Code itself: every turn Handoff runs
// ends with a result that gives each model's real window (modelUsage[model].contextWindow). Kept in
// data/context-windows.json so sessions open in Claude Desktop, which Handoff only reads, can use it too.
// Until a model has been seen: 200k, or 1M once a chat holds more than 200k (it can't be smaller).
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT = 200_000, LONG = 1_000_000;
const key = m => String(m || '').replace(/\[1m\]$/i, '').toLowerCase();

export class ContextWindows {
  constructor({ dataDir }) {
    this.file = path.join(dataDir, 'context-windows.json');
    try { this.map = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { this.map = {}; }
  }

  learn(model, window) {
    const k = key(model), w = Math.round(Number(window));
    if (!k || !(w >= 1000) || this.map[k] === w) return;
    this.map[k] = w;
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.map, null, 2)); } catch { /* kept in memory */ }
  }

  // { window, known (reported by Claude Code, not assumed), pct }
  of(model, tokens = 0) {
    const known = this.map[key(model)];
    const window = known && known >= tokens ? known : tokens > DEFAULT || /\[1m\]$/i.test(model || '') ? LONG : DEFAULT;
    return { window, known: !!known && known >= tokens, pct: Math.min(100, Math.round(tokens / window * 100)) };
  }
}
