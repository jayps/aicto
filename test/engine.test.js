import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine, DEFAULTS, safeLink } from '../src/engine/engine.js';
import { Store } from '../src/engine/store.js';
import { run, sleep } from '../src/engine/util.js';
import { FakeBoard, FakeClaude, FakeGitHub, makeProject, goodAgent, REPORT } from './fake/sample.js';

import { desk, push, inMain, TAG } from './fake/desk.js';

test('tag to staging, and nothing merges before JP approves', async t => {
  const x = await desk(t, [{ id: 1, title: 'Filter users', tags: TAG }]); x.e.start(); const k = await x.lane(1, 'review');
  assert.equal(x.board.get(1).column, 'In review'); assert.equal(x.github.merged.length, 0); assert.doesNotMatch(await inMain(x), /id="role"/); assert.equal(k.report.summary[0], REPORT.summary[0]);
  assert.match((await run('git', ['--git-dir', x.project.repos[0].remote, 'log', '-1', '--format=%B%an', k.run.branch])).stdout, /feat\(users\).*AB#1\s+Test/s);
  assert.doesNotMatch((await run('git', ['--git-dir', x.project.repos[0].remote, 'ls-tree', '-r', '--name-only', k.run.branch])).stdout, /\.env|\.log/);
  await x.e.act('approve', { id: 1 }); await x.lane(1, 'staging'); assert.match(await inMain(x), /id="role"/); await sleep(100); assert.equal(x.board.get(1).column, 'On staging');
  const r = x.e.store.get('record', 1); assert.equal(r.who, 'claude'); assert.equal(fs.existsSync(x.e.work.ws(k)), false);
  await x.e.act('close', { id: 1, text: 'All good' }); assert.deepEqual(x.board.comments, [{ id: 1, t: 'All good' }]); assert.equal(x.board.get(1).column, 'Closed');
});
test('sending it back makes a second round on the same pull request', async t => {
  const x = await desk(t, [{ id: 1, title: 'Filter users', tags: TAG }]); x.e.start(); await x.lane(1, 'review'); const s = x.e.tickets.get(1).run.session;
  await x.e.act('back', { id: 1, text: 'Call it Show role' }); await sleep(50); const k = await x.lane(1, 'review'); assert.equal(k.round, 2); assert.equal(k.who, 'both'); assert.equal(x.github.prs.length, 1); assert.equal(k.run.session, s, 'same agent');
  await x.e.act('approve', { id: 1 }); await x.lane(1, 'staging'); assert.match(await inMain(x), /Show role/); assert.match(x.e.store.get('record', 1).did.you, /Sent it back once/);
});
test('only JP\'s own tag starts work', async t => {
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG, taggedBy: 'Sipho' }, { id: 2, title: 'B' }]); x.e.start(); await x.lane(1, 'suggest'); await x.lane(2, 'suggest'); assert.equal(x.e.tickets.get(1).by, 'Sipho');
  await x.e.act('tag', { ids: [2] }); await x.lane(2, 'review'); assert.deepEqual(x.board.get(2).tags, ['ready-for-claude']); assert.equal(x.e.tickets.get(1).lane, 'suggest');
});
test('one answer up front, then Claude takes over', async t => {
  const q = { text: 'How long?', why: 'Missing.', options: [{ label: '7 days', detail: '', suggested: true }, { label: '1 day', detail: '', suggested: false }] };
  const x = await desk(t, [{ id: 1, title: 'Expire links' }], { verdicts: { 1: { verdict: 'input', fit: '', question: q } } }); x.e.start(); await x.lane(1, 'answer'); await x.e.act('answer', { id: 1, text: '7 days' }); await x.lane(1, 'review');
  assert.ok(x.board.get(1).tags.length); assert.match(x.sdk.runs.find(r => /one of JP's agents/.test(r.options.systemPrompt.append)).prompt, /How long\? 7 days/);
});
test('an agent that stops to ask waits, and carries on in the same session', async t => {
  let n = 0; const good = goodAgent(false);
  const x = await desk(t, [{ id: 1, title: 'Email report', tags: TAG }], { script: { default: async a => { if (!n++) { await a.desk('ask_jp', { about: 'cost', question: 'Pay for it?', why: 'It costs money.', options: [{ label: 'Paid service', detail: 'R190 a month', suggested: true }, { label: 'Shared mailbox', detail: 'Free', suggested: false }] }); await sleep(500); throw new Error('aborted'); } assert.match(a.prompt, /answered: Shared mailbox/); await good(a); } } });
  x.e.start(); const k = await x.lane(1, 'answer'); assert.equal(k.q.options[0].suggested, false, 'never suggests spending'); await x.e.act('answer', { id: 1, text: 'Shared mailbox' }); await x.lane(1, 'review'); assert.equal(x.sdk.runs.filter(r => r.options.resume).length, 1);
});
test('deployment changes are held on this Mac until JP says yes', async t => {
  const wf = async a => { await a.use('Write', { file_path: path.join(a.cwd, 'repos/portal/.github/workflows/deploy.yml'), content: 'on: push\n' }); await a.desk('finish', { ...REPORT, no_demo_because: 'Nothing to see.' }); };
  const x = await desk(t, [{ id: 1, title: 'Deploy', tags: TAG }], { script: { default: wf } }); x.e.start(); const k = await x.lane(1, 'answer'); assert.match(k.q.text, /deployed/); assert.equal(x.github.prs.length, 0);
  assert.equal((await run('git', ['--git-dir', x.project.repos[0].remote, 'branch', '--list', 'aicto/*'])).stdout, ''); await x.e.act('answer', { id: 1, text: 'Yes, go ahead' }); await x.lane(1, 'review'); assert.equal(x.github.prs.length, 1);
});
test('the second agent sends real problems back, then its other worries go to JP', async t => {
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]); const none = { problems: [], cost: [], security: [], beyond: [] }; x.sdk.reviews = [{ ...none, problems: ['The count is wrong'] }, { ...none, beyond: ['It also hides admins.'] }];
  x.e.start(); const k = await x.lane(1, 'answer'); assert.match(k.q.why, /hides admins/); assert.equal(k.run.reviews, 2); await x.e.act('answer', { id: 1, text: 'Yes, that\'s fine' }); await x.lane(1, 'review');
});
test('failing GitHub checks go back to the agent, not to JP', async t => { const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]); x.github.failNext = 1; x.e.start(); const k = await x.lane(1, 'review'); assert.equal(k.run.fixes, 1); assert.ok(x.sdk.runs.some(r => /missing semicolon/.test(r.prompt))); });
test('a clash with newer work is settled and shown again', async t => {
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]); x.e.start(); await x.lane(1, 'review'); await push(x, 'other.txt', () => 'new\n'); x.github.conflictNext = 1; await x.e.act('approve', { id: 1 }); await sleep(150); const k = await x.lane(1, 'review'); assert.equal(k.round, 2); assert.equal(x.github.merged.length, 0);
  const parents = (await run('git', ['--git-dir', x.project.repos[0].remote, 'log', '--merges', '-1', '--format=%P', k.run.branch])).stdout.trim().split(' '); assert.equal(parents.length, 2); await x.e.act('approve', { id: 1 }); await x.lane(1, 'staging');
});
test('a refused merge comes back with the reason', async t => { const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]); x.e.start(); await x.lane(1, 'review'); x.github.refuse = 'GitHub wants another person to review this first.'; await x.e.act('approve', { id: 1 }); await sleep(150); assert.match((await x.lane(1, 'review')).block, /another person/); });
test('quitting in the middle loses nothing', async t => {
  let n = 0; const good = goodAgent(false), x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { if (!n++) { await a.desk('progress', { step: 'build', note: 'Building' }); await new Promise((_, no) => a.sig.addEventListener('abort', () => no(new Error('aborted')))); } await good(a); } } });
  x.e.start(); for (let i = 0; i < 100 && x.e.tickets.get(1)?.note !== 'Building'; i++) await sleep(50); await x.e.close(); x.e = x.mk(); assert.equal(x.e.tickets.get(1).lane, 'run'); x.e.start(); await x.lane(1, 'review'); assert.match(x.sdk.runs.findLast(r => r.options.resume).prompt, /interrupted/);
});
test('at the plan limit everything waits, then carries on', async t => { const x = await desk(t, [{ id: 1, title: 'A' }]); x.sdk.limitOnce = Date.now() + 700; x.e.start(); await sleep(300); assert.ok(x.e.snapshot().limitUntil); assert.equal(x.e.tickets.get(1).lane, 'new'); x.e.flags.limitUntil = 0; x.e.tick(); await x.lane(1, 'suggest'); });
test('an API key is refused, because it would cost money', async t => { const x = await desk(t, [{ id: 1, title: 'A' }]); x.sdk.keySource = 'ANTHROPIC_API_KEY'; x.e.start(); await sleep(400); assert.match(x.e.problems.claude, /API key/); });
test('three failures become one question', async t => { const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async () => { throw new Error('boom'); } } }); x.e.start(); const k = await x.lane(1, 'answer'); assert.equal(k.q.kind, 'stuck'); await x.e.act('answer', { id: 1, text: 'I\'ll take it' }); assert.equal(x.e.tickets.get(1).lane, 'mine'); });
test('messages reach a running agent after its next step', async t => {
  let heard, on; const ready = new Promise(r => on = r), good = goodAgent(false), x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { on(); await sleep(300); heard = (await a.desk('progress', { step: 'build', note: 'x' })).heard; await good(a); } } });
  x.e.start(); await ready; await x.e.act('tellAgent', { id: 1, text: 'Use the short name' }); await x.lane(1, 'review'); assert.match(heard, /short name/);
});
test('stop takes the tag off and merges nothing', async t => { const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { await new Promise((_, no) => a.sig.addEventListener('abort', () => no(new Error('aborted')))); } } }); x.e.start(); await x.lane(1, 'run'); await sleep(300); await x.e.act('stopTicket', { id: 1 }); assert.equal(x.e.tickets.get(1).lane, 'suggest'); assert.deepEqual(x.board.get(1).tags, []); });
test('two agents work side by side and take turns with the project', async t => { const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }, { id: 2, title: 'B', tags: TAG }, { id: 3, title: 'C', tags: TAG }], { settings: { agents: 2 } }); let most = 0; x.e.on('change', s => { most = Math.max(most, s.tickets.filter(k => k.lane === 'run').length); }); x.e.start(); for (const i of [1, 2, 3]) await x.lane(i, 'review'); assert.ok(most >= 2); });
test('pause and resume', async t => { const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]); await x.e.act('pause', { on: true }); x.e.start(); await sleep(300); assert.equal(x.e.tickets.get(1).lane, 'new'); await x.e.act('pause', { on: false }); await x.lane(1, 'review'); });
test('manual work: guide, chat, outcome, record', async t => {
  const guide = { where: 'Entra', steps: ['One', 'Two'], hello: 'Hi', asks: [] }, x = await desk(t, [{ id: 1, title: 'Contractors' }], { verdicts: { 1: { verdict: 'you', fit: '', guide } } }); x.sdk.notes = [{ text: 'Assignment required locks out everyone who is not on the list.', topics: ['entra'] }, { text: 'Ask Naledi first.', topics: [] }, { text: 'The key is AKIAABCDEFGHIJKLMNOP.', topics: [] }];
  x.e.start(); await x.lane(1, 'mine'); await x.e.act('chat', { id: 1, text: 'Teach me' }); assert.equal(x.e.tickets.get(1).chat.length, 2); await x.e.act('close', { id: 1, text: 'Eight invited.' }); await sleep(150);
  assert.equal(x.e.store.get('record', 1).who, 'you'); assert.deepEqual(x.e.store.all('note').map(n => n.text), ['Assignment required locks out everyone who is not on the list.']); assert.equal(x.e.store.findNotes('contractors locked out of the list').length, 1);
});
test('messages become items once, with safe links only', async t => {
  const x = await desk(t, [], { settings: { inbox: { teams: true, gmail: true, outlook: false } }, wait: { inbox: 0 } }); const it = { source: 'gmail', key: 'a', from: 'P', action: 'Reply', context: '', at: '2026-12-23T08:00:00Z', link: 'https://evil.example/', suspicious: false };
  x.sdk.inbox = { read: ['gmail'], items: [it, { ...it, source: 'outlook', key: 'b' }] }; x.e.start(); await sleep(300); const l = x.e.snapshot().items; assert.equal(l.length, 1); assert.equal(l[0].link, null); assert.match(x.e.problems.inbox, /Teams/);
  await x.e.act('item', { id: 'gmail:a', how: 'done' }); await sleep(500); assert.equal(x.e.snapshot().items.length, 0); assert.equal(safeLink('https://teams.microsoft.com/l/1'), 'https://teams.microsoft.com/l/1'); assert.equal(safeLink('https://teams.microsoft.com@evil.example/'), null);
  const o = x.sdk.runs.find(r => /read JP's messages/.test(r.options.systemPrompt.append)).options, h = o.hooks.PreToolUse[0].hooks[0], ask = n => h({ hook_event_name: 'PreToolUse', tool_name: n, tool_input: {} }).then(r => r.hookSpecificOutput?.permissionDecision);
  assert.equal(await ask('mcp__claude_ai_Gmail__search_threads'), 'allow'); for (const n of ['mcp__claude_ai_Gmail__send_message', 'mcp__claude_ai_Gmail__create_draft', 'mcp__claude_ai_Microsoft_365__outlook_send_mail', 'mcp__claude_ai_Microsoft_365__teams_send_chat_message', 'Bash', 'WebFetch', 'mcp__claude_ai_Slack__search_threads']) assert.equal(await ask(n), 'deny', n);
});
test('agents run with no other sign-ins and inside the sandbox', async t => {
  process.env.GH_TOKEN = 'x'; process.env.ANTHROPIC_API_KEY = 'y'; const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]); x.e.start(); await x.lane(1, 'review'); const o = x.sdk.runs.find(r => /one of JP's agents/.test(r.options.systemPrompt.append)).options; delete process.env.GH_TOKEN; delete process.env.ANTHROPIC_API_KEY;
  assert.equal(o.env.GH_TOKEN, undefined); assert.equal(o.env.ANTHROPIC_API_KEY, undefined); assert.equal(o.sandbox.enabled, true); assert.equal(o.sandbox.allowUnsandboxedCommands, false); assert.equal(o.strictMcpConfig, true);
  const out = await o.hooks.PostToolUse[0].hooks[0]({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { stdout: 'API_KEY is super-secret-value-123' } }); assert.equal(out.hookSpecificOutput.updatedToolOutput.stdout, 'API_KEY is [hidden]');
});
test('what a crash left running is stopped on the next start', async t => {
  const x = await desk(t, []); const { Stack } = await import('../src/engine/stack.js'), { Box } = await import('../src/engine/box.js'), f = path.join(x.data, 'running.json'), a = new Stack(x.project, x.data, new Box(x.data)); assert.equal(await a.up(1, x.project.root), 'up'); a.procs = []; a.owner = null; // as if the app had been killed
  await x.e.start(); await sleep(300); await assert.rejects(fetch(x.project.start[0].ready)); assert.equal(fs.existsSync(f), false);
});
