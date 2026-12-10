import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Store, normalize } from '../src/store.js';
import { Activity } from '../src/activity.js';

const line = o => JSON.stringify(o) + '\n';
let t0 = Date.parse('2026-01-01T10:00:00Z');
const at = () => new Date((t0 += 60e3)).toISOString();
const use = (id, name, input) => line({ type: 'assistant', timestamp: at(), message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, content, extra = {}) => line({ type: 'user', timestamp: at(), message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: !!extra.error }] }, ...(extra.toolUseResult ? { toolUseResult: extra.toolUseResult } : {}) });
function setup() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-activity-')));
  const id = crypto.randomUUID();
  fs.mkdirSync(path.join(home, 'projects', 'p'), { recursive: true });
  const file = path.join(home, 'projects', 'p', id + '.jsonl');
  return { id, file, activity: new Activity(new Store({ claudeHome: home })) };
}

test('activity: to-do list from TaskCreate / TaskUpdate, kept up to date as the transcript grows', async () => {
  const { id, file, activity } = setup();
  fs.writeFileSync(file,
    line({ type: 'user', timestamp: at(), message: { content: 'Add discount codes' } }) +
    use('c1', 'TaskCreate', { subject: 'Read the code', activeForm: 'Reading the code' }) + result('c1', 'Task #1 created successfully: Read the code') +
    use('c2', 'TaskCreate', { subject: 'Add codes' }) + result('c2', 'Task #2 created successfully: Add codes') +
    use('c3', 'TaskCreate', { subject: 'Will fail' }) + result('c3', 'Error', { error: true }) +
    use('u1', 'TaskUpdate', { taskId: '1', status: 'completed' }) +
    use('u2', 'TaskUpdate', { taskId: '2', status: 'in_progress' }));
  let a = await activity.of(id);
  assert.deepEqual(a.todos.map(t => [t.id, t.subject, t.status]), [['1', 'Read the code', 'completed'], ['2', 'Add codes', 'in_progress']]);
  assert.equal(a.todos[0].activeForm, 'Reading the code');
  assert.equal(a.prompts, 1);

  // only the new lines are read next time, and a half-written last line waits for its end
  const more = use('c4', 'TaskCreate', { subject: 'Write tests' }) + result('c4', 'Task #3 created successfully: Write tests') + use('u3', 'TaskUpdate', { taskId: '2', status: 'completed' });
  const partial = use('u4', 'TaskUpdate', { taskId: '3', status: 'deleted' });
  fs.appendFileSync(file, more + partial.slice(0, 30));
  a = await activity.of(id);
  assert.deepEqual(a.todos.map(t => [t.id, t.status]), [['1', 'completed'], ['2', 'completed'], ['3', 'pending']]);
  fs.appendFileSync(file, partial.slice(30));
  a = await activity.of(id);
  assert.deepEqual(a.todos.map(t => t.id), ['1', '2'], 'a deleted task leaves the list');

  // older Claude Code: TodoWrite replaces the whole list
  fs.appendFileSync(file, use('w1', 'TodoWrite', { todos: [{ content: 'One', status: 'completed', activeForm: 'Doing one' }, { content: 'Two', status: 'in_progress', activeForm: 'Doing two' }] }));
  a = await activity.of(id);
  assert.deepEqual(a.todos.map(t => [t.subject, t.status]), [['One', 'completed'], ['Two', 'in_progress']]);
});

test('activity: plan, changed files, commands, sub-agents (also in the background) and timing', async () => {
  const { id, file, activity } = setup();
  fs.writeFileSync(file,
    use('p1', 'ExitPlanMode', { plan: '## Plan\n1. Do it' }) + result('p1', 'User has approved your plan. You can now start coding.') +
    use('e1', 'Edit', { file_path: '/w/src/a.js', old_string: 'a', new_string: 'b' }) + result('e1', 'ok') +
    use('e2', 'Write', { file_path: '/w/src/b.js', content: 'x' }) + result('e2', 'ok') +
    use('e3', 'Edit', { file_path: '/w/src/a.js', old_string: 'b', new_string: 'c' }) + result('e3', 'ok') +
    use('b1', 'Bash', { command: 'npm test', description: 'Run tests' }) + result('b1', 'pass') +
    use('b2', 'Bash', { command: 'npm run lint' }) + result('b2', 'lint failed', { error: true }) +
    use('a1', 'Agent', { description: 'Find callers', subagent_type: 'Explore', prompt: 'Find every caller' }) + result('a1', 'Two callers.') +
    use('a2', 'Agent', { description: 'Long audit', prompt: 'Audit it' }) + result('a2', 'Launched', { toolUseResult: { status: 'async_launched', agentId: 'abc123' } }) +
    use('p2', 'ExitPlanMode', { plan: 'Second plan' }) + result('p2', 'The user doesn\'t want to proceed: use SQLite instead', { error: true }));
  let a = await activity.of(id);
  assert.deepEqual(a.plan && [a.plan.text, a.plan.status], ['Second plan', 'rejected']);
  assert.match(a.plan.feedback, /SQLite/);
  assert.deepEqual(a.files.map(f => [f.path, f.changes]), [['/w/src/a.js', 2], ['/w/src/b.js', 1]], 'most recently changed first');
  assert.deepEqual(a.commands.map(c => [c.command, c.ok]), [['npm run lint', false], ['npm test', true]]);
  assert.deepEqual(a.agents.map(x => [x.description, x.type, x.status]), [['Long audit', 'general-purpose', 'background'], ['Find callers', 'Explore', 'done']]);
  assert.equal(a.agents[0].agentId, 'abc123');
  assert.equal(a.last - a.first, 17 * 60e3);
  fs.appendFileSync(file, line({ type: 'user', timestamp: at(), message: { content: '<task-notification>\n<task-id>abc123</task-id>\n<tool-use-id>a2</tool-use-id>\n<status>completed</status>\n<summary>Agent "Long audit" finished</summary>\n<result>No problems found.</result>\n</task-notification>' } }));
  a = await activity.of(id);
  assert.deepEqual([a.agents[0].status, a.agents[0].result], ['done', 'No problems found.']);
  assert.equal(a.prompts, 0, 'a task notification is not a prompt');
});

test('a plan shows as a plan event with its text', () => {
  const ev = normalize({ type: 'assistant', uuid: 'u', message: { content: [{ type: 'tool_use', id: 'p', name: 'ExitPlanMode', input: { plan: '# Plan' } }] } });
  assert.deepEqual(ev.map(e => [e.kind, e.id, e.text]), [['plan', 'p', '# Plan']]);
});

test('sub-agent runs: listed from their files next to the chat, and readable', async () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-agents-')));
  const id = crypto.randomUUID();
  const dir = path.join(home, 'projects', 'p');
  fs.mkdirSync(path.join(dir, id, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.jsonl'), use('a1', 'Agent', { description: 'Find callers', prompt: 'Find them' }));
  const sub = path.join(dir, id, 'subagents');
  fs.writeFileSync(path.join(sub, 'agent-abc123.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Find callers', toolUseId: 'a1' }));
  fs.writeFileSync(path.join(sub, 'agent-abc123.jsonl'),
    line({ isSidechain: true, type: 'user', uuid: 's1', message: { role: 'user', content: 'Find every caller of total()' } }) +
    line({ isSidechain: true, type: 'assistant', uuid: 's2', message: { content: [{ type: 'text', text: 'Two callers.' }] } }));
  fs.writeFileSync(path.join(sub, 'agent-old.jsonl'), ''); // no meta (older versions)
  const store = new Store({ claudeHome: home });
  const list = await store.subagents(id);
  assert.deepEqual(list.map(a => [a.agentId, a.type, a.toolUseId]).sort(), [['abc123', 'Explore', 'a1'], ['old', '', '']]);
  const t = await store.readSubagent(id, 'abc123');
  assert.deepEqual(t.events.map(e => [e.kind, e.text]), [['user', 'Find every caller of total()'], ['assistant', 'Two callers.']]);
  assert.equal(await store.readSubagent(id, '../../etc'), null);
  assert.equal(await store.readSubagent(id, 'missing'), null);
  assert.deepEqual(await store.subagents(crypto.randomUUID()), null);
});

test('activity: the step list Claude Desktop shows (update_plan), and what is running now', async () => {
  const { id, file, activity } = setup();
  const P = 'mcp__ccd_turn__update_plan';
  fs.writeFileSync(file,
    line({ type: 'user', timestamp: at(), message: { content: 'Split it into phases' } }) +
    use('p1', P, { items: [{ content: 'Re-read the plan', status: 'in_progress' }, { content: 'Split phases', status: 'pending' }, { content: 'Implement', status: 'pending' }, { content: 'Report', status: 'pending' }], scope: 'first_task' }) + result('p1', 'Plan shown (4 steps).') +
    use('p2', P, { advance: true }) + result('p2', 'ok'));
  let a = await activity.of(id);
  assert.deepEqual(a.todos.map(t => t.status), ['completed', 'in_progress', 'pending', 'pending']);
  assert.equal(a.todos[1].subject, 'Split phases');
  assert.deepEqual(a.running, [], 'bookkeeping is not "running"');

  // {done, start}: out of order; then a subagent and a command start and the agent is still going
  fs.appendFileSync(file,
    use('p3', P, { done: [2], start: 4 }) + result('p3', 'ok') +
    use('ag', 'Agent', { description: 'Implement phase 1', subagent_type: 'general-purpose', prompt: 'x' }) +
    use('sh', 'Bash', { command: 'npm test', description: 'Run the tests' }) + result('sh', 'ok'));
  a = await activity.of(id);
  assert.deepEqual(a.todos.map(t => t.status), ['completed', 'completed', 'pending', 'in_progress']);
  assert.equal(a.running.length, 1);
  assert.equal(a.running[0].kind, 'agent');
  assert.equal(a.running[0].text, 'Implement phase 1');
  assert.ok(a.running[0].ts > 0);

  // the agent finishes; wrap-up checks off the step in progress; a new list replaces the old one
  fs.appendFileSync(file, result('ag', 'done') + use('w', 'mcp__ccd_turn__wrap_up', { recap: 'x' }) + result('w', 'ok'));
  a = await activity.of(id);
  assert.deepEqual(a.running, []);
  assert.equal(a.todos[3].status, 'completed');
  fs.appendFileSync(file, use('p4', P, { items: [{ content: 'Next task', status: 'in_progress' }], scope: 'continuation' }));
  assert.deepEqual((await activity.of(id)).todos.map(t => t.subject), ['Next task']);
});

test('activity: how full the context is, and what compacting did; window sizes learned from Claude Code', async () => {
  const { id, file, activity } = setup();
  const reply = (input, read, write, out, model = 'claude-opus-5-5') => line({ type: 'assistant', timestamp: at(), message: { model, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: out } } });
  fs.writeFileSync(file, line({ type: 'user', timestamp: at(), message: { content: 'hi' } }) + reply(10, 150000, 2000, 500));
  let c = (await activity.of(id)).context;
  assert.equal(c.tokens, 152510);
  assert.equal(c.model, 'claude-opus-5-5');
  // a side-chain (subagent) reply doesn't count
  fs.appendFileSync(file, line({ type: 'assistant', isSidechain: true, timestamp: at(), message: { model: 'x', usage: { input_tokens: 9e5 }, content: [] } }));
  assert.equal((await activity.of(id)).context.tokens, 152510);
  fs.appendFileSync(file, line({ type: 'system', subtype: 'compact_boundary', timestamp: at(), compactMetadata: { trigger: 'manual', preTokens: 152510, postTokens: 18000 } }));
  c = (await activity.of(id)).context;
  assert.equal(c.tokens, 18000);
  assert.equal(c.before, 152510);
  assert.ok(c.compactedAt > 0);

  const { ContextWindows } = await import('../src/context.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-ctxw-'));
  const w = new ContextWindows({ dataDir: dir });
  assert.deepEqual(w.of('claude-opus-5-5', 50000), { window: 200000, known: false, pct: 25 });
  assert.deepEqual(w.of('claude-opus-5-5', 400000), { window: 1000000, known: false, pct: 40 }, 'past 200k: it must be the long window');
  w.learn('claude-opus-5-5[1m]', 1000000);
  assert.deepEqual(new ContextWindows({ dataDir: dir }).of('claude-opus-5-5', 50000), { window: 1000000, known: true, pct: 5 }, 'kept on disk');
});
