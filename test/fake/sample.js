/* Stand-ins for Claude, the board and GitHub. The engine, git, the test browser and the window are the real ones.
   Used by the tests, and by `npm run sample` to look around without touching anything real. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { run, today, now } from '../../src/engine/util.js';
import { sameTag } from '../../src/engine/board.js';

export const PORT = 4873 + (process.env.NODE_TEST_CONTEXT ? process.pid % 900 : 0); // test files run side by side
const PAGE = `<!doctype html><meta charset="utf-8"><title>Users</title><style>body{font:16px system-ui;margin:40px;max-width:900px}table{width:100%;border-collapse:collapse;margin-top:20px}td,th{text-align:left;padding:10px;border-top:1px solid #ddd}select,button{font:inherit;padding:8px}</style>
<h1>Users</h1><!--filter--><p id="n"></p><table><thead><tr><th>Name</th><th>Role</th></tr></thead><tbody id="b"></tbody></table>
<script>const U=[['Ayanda M.','Site manager'],['Chris B.','Admin'],['Fatima K.','Finance'],['Johan V.','Site manager'],['Lerato S.','Finance']];const draw=()=>{const r=document.getElementById('role')?.value||'';const l=U.filter(u=>!r||u[1]===r);b.innerHTML=l.map(u=>'<tr><td>'+u[0]+'</td><td>'+u[1]+'</td></tr>').join('');n.textContent=l.length+' people'};draw()</script>`;

export async function makeProject(dir) {
  const root = path.join(dir, 'atlas'), repo = path.join(root, 'repos/portal'), remote = path.join(dir, 'remote.git');
  fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(remote, { recursive: true, force: true }); fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'Sample project.\n'); fs.writeFileSync(path.join(repo, 'index.html'), PAGE); fs.writeFileSync(path.join(repo, '.gitignore'), '.env\nnode_modules\n'); fs.writeFileSync(path.join(repo, '.env'), `API_KEY=super-secret-value-123\nPORT=${PORT}\n`);
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'portal', private: true, scripts: { start: 'node server.mjs' } }, null, 2));
  fs.writeFileSync(path.join(repo, 'server.mjs'), `import http from 'node:http';import fs from 'node:fs';http.createServer((q,r)=>{r.setHeader('content-type','text/html');r.end(fs.readFileSync(new URL('./index.html',import.meta.url)))}).listen(${PORT},'127.0.0.1')\n`);
  const g = (...a) => run('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...a]);
  await run('git', ['init', '-q', '-b', 'main', repo]); await g('config', 'user.name', 'Test'); await g('config', 'user.email', 'test@example.com'); await g('add', '-A'); await g('commit', '-q', '-m', 'feat: start');
  await run('git', ['clone', '-q', '--bare', repo, remote]); await g('remote', 'add', 'origin', remote);
  return { root, name: 'atlas', repos: [{ name: 'portal', folder: 'repos/portal', path: repo, github: 'sample/portal', remote, base: 'main', what: 'the portal', first: true, install: '' }], start: [{ name: 'portal', folder: 'repos/portal', command: 'npm start', stays: true, ready: `http://127.0.0.1:${PORT}/` }], ports: [PORT], howto: '' };
}

export class FakeBoard {
  constructor(items) { this.me = { id: 'me', name: 'JP' }; this.columns = ['Next up', 'In Progress', 'In review', 'On staging', 'Closed'].map(name => ({ name })); this.list = items.map((x, i) => ({ rev: 1, order: i, column: 'Next up', tags: [], ask: '', criteria: '', assignee: null, creator: 'Naledi Dube', url: `https://dev.azure.com/sample/atlas/_workitems/edit/${x.id}`, taggedBy: 'me', ...x })); this.comments = []; }
  async connect() { return { me: this.me, board: 'Stories', columns: this.columns.map(c => c.name) }; }
  out(x) { return { ...structuredClone(x), words: x.title + x.ask + x.criteria }; }
  async inColumns(c) { return this.list.filter(x => c.includes(x.column)).map(x => this.out(x)); }
  async items(ids) { return this.list.filter(x => ids.includes(x.id)).map(x => this.out(x)); }
  get(id) { return this.list.find(x => x.id === id); }
  async taggedByMe(id) { const x = this.get(id); return x.taggedBy === 'me' ? { mine: true } : { mine: false, by: x.taggedBy }; }
  async addTag(id, t) { const x = this.get(id); if (!x.tags.some(y => sameTag(y, t))) { x.tags.push(t); x.taggedBy = 'me'; x.rev++; } }
  async dropTag(id, t) { const x = this.get(id); x.tags = x.tags.filter(y => !sameTag(y, t)); x.rev++; }
  async move(id, c) { this.get(id).column = c; this.get(id).rev++; }
  async comment(id, t) { this.comments.push({ id, t }); }
  async finished() { return []; }
  url(id) { return this.get(id)?.url; }
}
export class FakeGitHub {
  constructor(remote) { this.remote = remote; this.prs = []; this.merged = []; this.failNext = 0; this.conflictNext = 0; this.refuse = null; }
  async gitEnv() { return process.env; } async connect() { return 'sample'; }
  async openPr(repo, p) { let x = this.prs.find(y => y.branch === p.branch); if (!x) this.prs.push(x = { number: this.prs.length + 1, ...p }); Object.assign(x, p); return { number: x.number, url: `https://github.com/${repo}/pull/${x.number}` }; }
  async checks() { if (this.failNext) { this.failNext--; return { state: 'fail', failed: [{ name: 'lint' }] }; } return { state: 'pass' }; }
  async failureText() { return 'lint: missing semicolon'; }
  async merge(repo, n, sha) {
    if (this.conflictNext) { this.conflictNext--; return { conflict: true }; } if (this.refuse) return { refused: this.refuse };
    const p = this.prs.find(x => x.number === n), tip = (await run('git', ['--git-dir', this.remote, 'rev-parse', p.branch])).stdout.trim(); if (tip !== sha) return { refused: 'Someone changed this pull request after the demo was made.' };
    await run('git', ['--git-dir', this.remote, 'update-ref', 'refs/heads/main', sha]); this.merged.push(n); return { sha };
  }
  async deployed() { return { state: 'ok' }; }
}

/** A scripted Claude. `play` maps a ticket id to what its agent does, as an async function that gets the tools. */
export class FakeClaude {
  constructor(script = {}) { this.script = script; this.runs = []; this.limitOnce = null; }
  tool(name, description, shape, handler) { return { name, description, shape, handler }; }
  createSdkMcpServer(o) { return { type: 'sdk', ...o }; }
  query({ prompt, options }) {
    const me = this; me.runs.push({ prompt, options });
    return (async function* () {
      const sys = options.systemPrompt.append, id = options.resume || crypto.randomUUID(), sig = options.abortController.signal;
      yield { type: 'system', subtype: 'init', session_id: id, apiKeySource: me.keySource || 'none', mcp_servers: [{ name: 'claude.ai Gmail' }, { name: 'claude.ai Microsoft 365' }] };
      if (me.limitOnce) { const r = me.limitOnce; me.limitOnce = null; yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: r } }; return; }
      const hook = async (n, i) => { for (const m of options.hooks[n]) for (const h of m.hooks) { const o = (await h({ hook_event_name: n, ...i }, 'x', { signal: sig })).hookSpecificOutput; if (o) return o; } return {}; };
      const use = async (tool, input) => { // a tool call, through the same gates as the real one
        if (sig.aborted) throw new Error('aborted'); const p = await hook('PreToolUse', { tool_name: tool, tool_input: input }); if (p.permissionDecision === 'deny') return { denied: p.permissionDecisionReason };
        let r; const m = tool.match(/^mcp__desk__(.+)$/);
        if (m) r = await options.mcpServers.desk.tools.find(t => t.name === m[1]).handler(input); else if (tool === 'Write') { fs.mkdirSync(path.dirname(input.file_path), { recursive: true }); fs.writeFileSync(input.file_path, input.content); r = 'ok'; } else r = input.result ?? 'ok';
        const q = await hook('PostToolUse', { tool_name: tool, tool_input: input, tool_response: r }); if (sig.aborted) throw new Error('aborted'); return { out: q.updatedToolOutput ?? r, heard: q.additionalContext };
      };
      const desk = (n, a = {}) => use('mcp__desk__' + n, a), ok = x => ({ type: 'result', subtype: 'success', is_error: false, session_id: id, ...x });
      let data, text = 'Done.';
      if (/You are one of JP's agents/.test(sys)) { const n = +path.basename(options.cwd); await (me.script[n] || me.script.default)({ use, desk, prompt, cwd: options.cwd, n, round: me.runs.filter(r => r.options.cwd === options.cwd && /one of JP's agents/.test(r.options.systemPrompt.append)).length, sig }); }
      else if (/^You sort tickets/.test(sys)) data = { tickets: [...prompt.matchAll(/<ticket>\n#(\d+) (.*)/g)].map(m => ({ id: +m[1], ...(me.verdicts?.[m[1]] || { verdict: 'claude', fit: 'Clear ask, easy to show in a demo.' }) })) };
      else if (/check another agent's work/.test(sys)) data = me.reviews?.shift() || { problems: [], cost: [], security: [], beyond: [] };
      else if (/read JP's messages/.test(sys)) data = me.inbox || { read: ['teams', 'outlook', 'gmail'], items: [] };
      else if (/small knowledge base/.test(sys)) data = { notes: me.notes || [] };
      else if (/chief of staff in an app/.test(sys)) data = { reply: 'All on track.', messages: [] };
      else if (/patient, friendly teacher/.test(sys)) text = 'Think of Entra as the guest list for your apps. Shall we open it together?';
      else if (/Draft a reply/.test(sys)) text = 'Hi Pieter, thanks for sending this. I\'ll have a look and get back to you by [day].';
      else if (/short summary of JP's finished work/.test(sys)) text = 'We finished two pieces of work this month.\n\n- People can filter users by role.';
      yield { type: 'assistant', session_id: id, message: { content: [{ type: 'text', text }] } }; yield ok({ result: text, structured_output: data });
    })();
  }
}
export const STEPS_FILTER = [{ do: 'open', target: `http://localhost:${PORT}/`, caption: 'The user list today' }, { do: 'choose', target: '#role', text: 'Site manager', caption: 'Pick Site manager. The list narrows' }, { do: 'choose', target: '#role', text: 'Finance', caption: 'Pick Finance instead' }];
export const REPORT = { summary: ['Admins can now filter the user list by role.', 'The number of people found shows next to it.'], criteria: [{ text: 'Pick a role', how: 'Tried every role in the browser.' }], choices: [], commit: 'feat(users): filter the list by role', testers: { to: 'Naledi', message: 'Hi Naledi, you can now filter users by role on staging. Could you try two roles and tell me if anything looks off?' } };
/** The normal path: build it, look at it, record it, hand it over. */
export const goodAgent = demo => async ({ desk, use, cwd, prompt }) => {
  await desk('progress', { step: 'build', note: 'Adding the filter to the user list' }); const f = path.join(cwd, 'repos/portal/index.html');
  await use('Write', { file_path: f, content: fs.readFileSync(f, 'utf8').replace(/<!--filter-->|<label>.*?<\/label>/s, `<label>${/sent it back/.test(prompt) ? 'Show role' : 'Role'} <select id="role" onchange="draw()"><option value="">All roles</option><option>Site manager</option><option>Finance</option><option>Admin</option></select></label>`) });
  await desk('progress', { step: 'test', note: 'Trying every role in the browser' }); await desk('project_up');
  if (demo) { const r = await desk('record_demo', { steps: STEPS_FILTER }); if (r.out?.isError) throw new Error(r.out.content[0].text); }
  await desk('project_down'); await desk('finish', { ...REPORT, ...(demo ? {} : { no_demo_because: 'Tested without a screen.' }) });
};

/** For `npm run sample`: a desk with something in every corner. */
export async function sample(dir) {
  for (const f of ['aicto.db', 'aicto.db-wal', 'aicto.db-shm', 'vault', 'work', 'demos']) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
  const { Store } = await import('../../src/engine/store.js'), { DEFAULTS } = await import('../../src/engine/engine.js'), project = await makeProject(dir), s = new Store(path.join(dir, 'aicto.db')), ago = n => { const d = new Date(); d.setDate(d.getDate() - n); return d; };
  s.put('app', 'settings', { ...DEFAULTS, ready: true, project, board: { org: 'sample', project: 'atlas' }, columns: { watch: ['Next up'], start: 'In Progress', review: 'In review', staging: 'On staging', done: 'Closed' } });
  [[1, 'Renew the staging certificate', 'you'], [2, 'Show totals on the site report', 'claude'], [9, 'Sign people out after 30 minutes idle', 'both'], [40, 'Stop duplicate invoice emails', 'claude'], [80, 'Fix sign-in on older phones', 'claude']].forEach(([n, title, who], i) => { s.put('record', 4100 + i, { id: 4100 + i, date: today(ago(n)), title, who, ask: 'Sample ticket.', decisions: [], did: { claude: who === 'you' ? '' : 'Built it.', you: 'Approved it.' }, outcome: 'Finished.' }); if (n < 7) s.put('event', 'e' + i, { id: 'e' + i, at: ago(n).toISOString(), kind: who === 'you' ? 'closed' : 'staging', title, who, ticket: 4100 + i }); }); s.close();
  const sdk = new FakeClaude({ default: goodAgent(true) }); const gh = new FakeGitHub(project.repos[0].remote);
  sdk.verdicts = { 4190: { verdict: 'input', fit: 'One detail is missing.', question: { text: 'How long should an invite link stay valid?', why: 'It\'s the only thing missing from the ticket.', options: [{ label: '7 days', detail: 'Long enough for a week of leave.', suggested: true }, { label: '24 hours', detail: 'Safer, but more people will ask again.', suggested: false }] } }, 4162: { verdict: 'you', fit: 'Needs clicking in Entra.', guide: { where: 'Microsoft Entra', steps: ['Open the admin portal under Enterprise apps', 'Check that the staff group is on the list', 'Invite each contractor'], hello: 'Three steps, and only one can hurt anyone. Have you used Entra before?', asks: ['I don\'t know Entra. Teach me', 'What could I break?'], warning: { title: 'This can lock staff out of the admin portal', why: 'It happened before, through a setting called Assignment required.', first: 'Add the staff group first.', ticket: 4102 } } } };
  sdk.inbox = { read: ['teams', 'outlook', 'gmail'], items: [{ source: 'teams', key: 'c1', from: 'Pieter', action: 'Approve the January release notes', context: 'Pieter wants to send them on Monday.', due: today(ago(-1)), at: now(), link: 'https://teams.microsoft.com/l/message/1', suspicious: false }, { source: 'gmail', key: 'g1', from: 'Accounts', action: 'Check if this is real', context: 'Someone asks you to change a supplier\'s bank account.', at: now(), link: 'https://evil.example/x', suspicious: true }] };
  return { sdk, github: gh, wait: { poll: 4000, checks: 500 }, board: new FakeBoard([{ id: 4168, title: 'Filter the user list by role', ask: 'Admins scroll to find people.', criteria: 'Pick a role. The count updates.', tags: ['ready-for-claude'] }, { id: 4190, title: 'Make invite links expire', ask: 'Links work forever.' }, { id: 4195, title: 'Fix the date format on invoices', ask: 'The month comes before the day.' }, { id: 4162, title: 'Let contractors sign in to the admin portal', ask: 'Eight contractors need access from January.' }]) };
}
