import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine, DEFAULTS } from '../../src/engine/engine.js';
import { Store } from '../../src/engine/store.js';
import { run, sleep } from '../../src/engine/util.js';
import { FakeBoard, FakeClaude, FakeGitHub, makeProject, goodAgent } from './sample.js';

export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aicto-test-'));
export async function desk(t, items, { script, wait, verdicts, settings } = {}) {
  const dir = tmp(), project = await makeProject(dir), data = path.join(dir, 'data'); fs.mkdirSync(data);
  const s = new Store(path.join(data, 'aicto.db')); s.put('app', 'settings', { ...DEFAULTS, ready: true, project, board: { org: 'o', project: 'p' }, columns: { watch: ['Next up'], start: 'In Progress', review: 'In review', staging: 'On staging', tested: 'Closed', done: 'Closed' }, inbox: {}, ...settings }); s.close();
  const sdk = new FakeClaude({ default: goodAgent(false), ...script }), board = new FakeBoard(items), github = new FakeGitHub(project.repos[0].remote), told = []; sdk.verdicts = verdicts;
  const mk = () => new Engine({ dir: data, sdk, board, github, notify: (...a) => told.push(a), wait: { poll: 200, checks: 20, noChecks: 0, retry: 20, inbox: 1e9, ...wait } });
  const x = { dir, data, sdk, board, github, told, project, mk, e: mk() }; t.after(async () => { await x.e.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  x.lane = async (id, ...l) => { for (let i = 0; i < 300; i++) { const y = x.e.tickets.get(id)?.lane; if (l.includes(y)) return x.e.tickets.get(id); await sleep(50); } assert.fail(`#${id} is ${x.e.tickets.get(id)?.lane}, not ${l}. ${JSON.stringify(x.e.tickets.get(id)?.run)} ${JSON.stringify(x.e.tickets.get(id)?.q)} ${JSON.stringify(x.e.problems)}`); };
  return x;
}
export const TAG = ['Ready for Claude'];
/** Someone else's work lands on main. */
export const push = async (x, f, edit) => { const d = fs.mkdtempSync(path.join(x.dir, 'mate-')), g = (...a) => run('git', ['-C', d, '-c', 'user.name=Mate', '-c', 'user.email=m@example.com', ...a]); await run('git', ['clone', '-q', x.project.repos[0].remote, d]); const p = path.join(d, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, edit(fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '')); await g('add', '-A'); await g('commit', '-qm', 'chore: other work'); await g('push', '-q', 'origin', 'HEAD:main'); };
export const inMain = (x, f = 'index.html') => run('git', ['--git-dir', x.project.repos[0].remote, 'show', 'main:' + f]).then(r => r.stdout);

