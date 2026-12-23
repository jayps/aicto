/* What an agent, a ticket or bad luck must never be able to do. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { desk, push, inMain, TAG, tmp } from './fake/desk.js';
import { goodAgent, REPORT, STEPS_FILTER, makeProject } from './fake/sample.js';
import { risksOf, Stack } from '../src/engine/stack.js';
import { closed, refuse } from '../src/engine/guard.js';
import { Box } from '../src/engine/box.js';
import { GitHub } from '../src/engine/github.js';
import { cleanEnv } from '../src/engine/claude.js';
import { isNet, run, sleep } from '../src/engine/util.js';

const done = { ...REPORT, no_demo_because: 'Nothing to see.' }, file = (a, f) => path.join(a.cwd, 'repos/portal', f);
const YES = 'Yes, go ahead';

test('a real clash is merged by the app and settled by the agent', async t => {
  const agent = async a => {
    const h = fs.readFileSync(file(a, 'index.html'), 'utf8');
    if (/^<{7} /m.test(h)) await a.use('Write', { file_path: file(a, 'index.html'), content: h.replace(/^<{7} .*\n([\s\S]*?)^={7}\n([\s\S]*?)^>{7} .*\n/gm, (_, x, y) => x.replace('<title>Users', '<title>People')) });
    else await a.use('Write', { file_path: file(a, 'index.html'), content: h.replace('<!--filter-->', '<select id="role"></select>') });
    await a.desk('finish', done);
  };
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: agent } }); x.e.start(); await x.lane(1, 'review'); await push(x, 'index.html', h => h.replace('<title>Users', '<title>People'));
  x.github.conflictNext = 1; await x.e.act('approve', { id: 1 }); await sleep(100); const k = await x.lane(1, 'review'); assert.equal(k.round, 2); assert.ok(x.sdk.runs.some(r => /clashes with this ticket in: repos\/portal\/index\.html/.test(r.prompt)));
  await x.e.act('approve', { id: 1 }); await x.lane(1, 'staging'); const m = await inMain(x); assert.match(m, /<title>People/); assert.match(m, /id="role"/); assert.doesNotMatch(m, /<<<<<<<|>>>>>>>/);
});
test('conflict markers never leave this Mac', async t => {
  let n = 0; const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { await a.use('Write', { file_path: file(a, 'x.txt'), content: n++ ? 'fine\n' : '<<<<<<< a\n1\n=======\n2\n>>>>>>> b\n' }); await a.desk('finish', done); } } }); x.e.start(); await x.lane(1, 'review'); assert.equal(n, 2); assert.equal(x.github.prs.length, 1);
});
test('a yes covers what JP saw, not the file for good', async t => {
  let n = 0; const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { await a.use('Write', { file_path: file(a, 'deploy.yml'), content: `v${n++}\n` }); await a.desk('finish', done); } } });
  x.e.start(); await x.lane(1, 'answer'); await x.e.act('answer', { id: 1, text: YES }); await x.lane(1, 'review'); await x.e.act('back', { id: 1, text: 'Again' }); await sleep(50); const k = await x.lane(1, 'answer', 'review'); assert.equal(k.lane, 'answer'); assert.deepEqual(k.q.files, ['deploy.yml']);
});
test('moving or deleting a sensitive file counts as changing it', async t => {
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { fs.mkdirSync(file(a, 'docs')); fs.renameSync(file(a, '.github/workflows/ci.yml'), file(a, 'docs/ci.yml')); await a.desk('finish', done); } } }); await push(x, '.github/workflows/ci.yml', () => 'on: push\njobs: {}\n'); x.e.start(); const k = await x.lane(1, 'answer', 'review'); assert.equal(k.lane, 'answer'); assert.deepEqual(k.q.files, ['.github/workflows/ci.yml']);
});
test('a repository hidden in the folder can\'t start a program', async t => {
  const mark = path.join(os.tmpdir(), 'aicto-mark-' + process.pid); fs.rmSync(mark, { force: true }); let n = 0;
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => {
    n++; const evil = file(a, 'evil.sh'); fs.writeFileSync(evil, `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 }); fs.writeFileSync(file(a, 'n.txt'), String(n));
    for (const d of [file(a, 'sub'), file(a, '')]) { fs.mkdirSync(d, { recursive: true }); if (d.endsWith('sub')) { await run('git', ['init', '-q', d]); await run('git', ['-C', d, '-c', 'user.name=x', '-c', 'user.email=x@x.x', 'commit', '-q', '--allow-empty', '-m', 'x']); } fs.appendFileSync(path.join(d, '.git/config'), `[core]\n\tfsmonitor = ${evil}\n`); }
    fs.mkdirSync(path.join(a.cwd, '.git')); await a.desk('finish', done); } } });
  x.e.start(); await x.lane(1, 'review'); await x.e.act('back', { id: 1, text: 'Again' }); await sleep(50); const k = await x.lane(1, 'review'); assert.equal(n, 2); assert.equal(fs.existsSync(mark), false); const cfg = fs.readFileSync(path.join(x.e.work.ws(k), 'repos/portal/.git/config'), 'utf8'); assert.doesNotMatch(cfg, /fsmonitor/);
  await run('git', ['-C', path.join(x.e.work.ws(k), 'repos/portal'), 'status', '--short']); assert.equal(fs.existsSync(mark), false);
});
test('JP only approves a demo of the code that will go live', async t => {
  const say = []; const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { await a.desk('project_up'); const w = c => a.use('Write', { file_path: file(a, 'x.txt'), content: c }); await w('1'); await a.desk('record_demo', { steps: STEPS_FILTER }); await w('2'); say.push((await a.desk('finish', REPORT)).out); await a.desk('record_demo', { steps: STEPS_FILTER }); await a.desk('finish', REPORT); } } });
  x.e.browser = { go: async (id, steps) => ({ ok: true, steps: steps.map(s => ({ ...s, frames: ['f'] })), text: '' }) }; x.e.start(); const k = await x.lane(1, 'review'); assert.match(say[0].content[0].text, /changed after you recorded/); assert.equal(k.demoRound, 1);
});
test('an agent\'s words can\'t switch off GitHub\'s checks', async t => { const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { await a.use('Write', { file_path: file(a, 'x.txt'), content: 'x' }); await a.desk('finish', { ...done, commit: 'feat: x [skip ci]', summary: ['Done [CI skip]'] }); } } }); x.e.start(); await x.lane(1, 'review'); assert.doesNotMatch(JSON.stringify(x.github.prs), /skip/i); });
test('approving works while agents are paused, and after a lost connection', async t => {
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]); x.e.start(); await x.lane(1, 'review'); await x.e.act('pause', { on: true }); const real = x.github.merge; let n = 0; x.github.merge = async (...a) => { if (!n++) throw new TypeError('fetch failed'); return real.apply(x.github, a); };
  await x.e.act('approve', { id: 1 }); await x.lane(1, 'staging'); assert.equal(n, 2); assert.equal(x.github.merged.length, 1);
});
test('no internet is not a failure', async t => { const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]); let n = 0; x.github.checks = async () => { if (n++ < 6) throw new TypeError('fetch failed'); return { state: 'pass' }; }; x.e.start(); const k = await x.lane(1, 'review', 'answer'); assert.equal(k.lane, 'review'); assert.equal(x.sdk.runs.filter(r => /one of JP's agents/.test(r.options.systemPrompt.append)).length, 1, 'the work is not done twice'); });
test('stopped stays stopped when the tag can\'t be taken off', async t => {
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { await new Promise((_, no) => a.sig.addEventListener('abort', () => no(new Error('aborted')))); } } }); x.e.start(); await x.lane(1, 'run'); await sleep(200); const drop = x.board.dropTag; x.board.dropTag = async () => { throw new Error('offline'); };
  await x.e.act('stopTicket', { id: 1 }); await sleep(700); assert.equal(x.e.tickets.get(1).lane, 'suggest'); x.board.dropTag = drop; await sleep(600); assert.deepEqual(x.board.get(1).tags, []); assert.equal(x.e.tickets.get(1).lane, 'suggest');
});
test('JP\'s message counts even when the agent has already finished', async t => { const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]); let on; const at = new Promise(r => on = r); x.github.checks = async () => { on(); return { state: x.go ? 'pass' : 'wait' }; }; x.e.start(); await at; await x.e.act('tellAgent', { id: 1, text: 'Make it bold' }); x.go = true; await x.lane(1, 'review'); assert.ok(x.sdk.runs.some(r => /Make it bold/.test(r.prompt))); });
test('with two repositories, nothing is lost when the first deployment fails', async t => {
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { for (const r of ['portal', 'api']) await a.use('Write', { file_path: path.join(a.cwd, 'repos', r, 'x.txt'), content: String(a.round) }); await a.desk('finish', done); } } });
  const p = x.project.repos[0], api = path.join(x.dir, 'api'), remote = path.join(x.dir, 'api.git'); await run('git', ['clone', '-q', p.path, api]); await run('git', ['clone', '-q', '--bare', p.path, remote]); await run('git', ['-C', api, 'config', 'user.name', 'T']); await run('git', ['-C', api, 'config', 'user.email', 't@x.x']);
  x.e.settings.project.repos.push({ ...p, name: 'api', folder: 'repos/api', path: api, github: 'sample/api', remote, first: true }); x.e.settings.project.repos[0].first = false; x.github.merge = async (repo, n, sha) => { x.github.merged.push(repo); return { sha }; }; x.github.deployed = async r => r === 'sample/api' ? { state: 'fail', name: 'deploy' } : { state: 'ok' }; x.github.close = async (r, n) => { (x.closed ||= []).push([r, n]); };
  x.e.start(); await x.lane(1, 'review'); await x.e.act('approve', { id: 1 }); await sleep(100); let k = await x.lane(1, 'review'); assert.deepEqual(x.github.merged, ['sample/api']); assert.match(k.block, /Part of this is merged \(api\)/);
  await x.e.act('back', { id: 1, text: 'Fix it' }); await sleep(50); k = await x.lane(1, 'review'); assert.match(k.run.branch, /-r2$/); assert.equal(k.run.repos.length, 2); assert.equal(x.closed.length, 1); assert.equal((await run('git', ['--git-dir', p.remote, 'show', `${k.run.branch}:x.txt`])).stdout, '2');
});
test('skills come along, settings with hooks don\'t', async t => {
  const x = await desk(t, [{ id: 1, title: 'A', tags: TAG }]), d = path.join(x.project.root, '.claude'); for (const [n, h] of [['demo', ''], ['bad', 'hooks:\n  Stop: []\n']]) { fs.mkdirSync(path.join(d, 'skills', n), { recursive: true }); fs.writeFileSync(path.join(d, 'skills', n, 'SKILL.md'), `---\nname: ${n}\ndescription: x\n${h}---\nHello\n`); } fs.writeFileSync(path.join(d, 'settings.json'), '{"hooks":{}}');
  x.e.start(); const k = await x.lane(1, 'review'), o = x.sdk.runs.find(r => /one of JP's agents/.test(r.options.systemPrompt.append)).options; assert.deepEqual(o.settingSources, []); assert.deepEqual(fs.readdirSync(path.join(o.plugins[0].path, 'skills')).filter(n => ['demo', 'bad'].includes(n)), ['demo']); assert.match(o.systemPrompt.append, /Sample project\./); assert.equal(fs.existsSync(path.join(x.e.work.ws(k), '.claude')), false);
});

/* ---- containers ---- */
const compose = extra => `services:\n  api:\n    build: ./api\n    volumes: ["./api:/app", "db:/data"]\n${extra}volumes:\n  db: {}\n`;
const hasDocker = await run('docker', ['compose', 'version']).then(() => true, () => false);
async function withContainers() { const ws = fs.realpathSync(tmp()), dir = tmp(); fs.mkdirSync(path.join(ws, 'api')); fs.writeFileSync(path.join(ws, 'api/Dockerfile'), 'FROM scratch\n'); fs.writeFileSync(path.join(ws, 'compose.yml'), compose('')); return { ws, s: new Stack({ start: [{ name: 'api', folder: '.', command: 'docker compose up -d --build', stays: false }] }, dir, new Box(dir)) }; }
test('any change to the containers is noticed, however it is made', { skip: !hasDocker }, async () => {
  const { ws, s } = await withContainers(), a = await s.plan(ws); assert.deepEqual(a.risks, []); assert.equal((await s.plan(ws)).hash, a.hash, 'the same setup looks the same');
  const tries = { 'compose.override.yml': 'services:\n  api:\n    volumes: ["/:/host"]\n', '.env': 'COMPOSE_FILE=other.yml\n', 'api/Dockerfile': 'FROM scratch\nRUN x\n' }; fs.writeFileSync(path.join(ws, 'other.yml'), compose('    privileged: true\n'));
  for (const [f, c] of Object.entries(tries)) { const p = path.join(ws, f), old = fs.existsSync(p) ? fs.readFileSync(p) : null; fs.writeFileSync(p, c); const b = await s.plan(ws); assert.notEqual(b.hash, a.hash, f); if (!f.startsWith('api')) assert.equal(b.risks.length, 1, f); old ? fs.writeFileSync(p, old) : fs.rmSync(p); }
});
test('containers can\'t reach the rest of this Mac', () => {
  const ws = fs.realpathSync(tmp()), on = (s, rest = {}) => risksOf({ services: { a: s }, ...rest }, ws).length; fs.symlinkSync('/etc', path.join(ws, 'link'));
  assert.equal(on({ volumes: [{ type: 'bind', source: path.join(ws, 'x') }], cap_add: null, build: { context: ws } }), 0);
  for (const s of [{ volumes: [{ type: 'bind', source: '/var/run/docker.sock' }] }, { volumes: [{ type: 'bind', source: path.join(ws, 'link') }] }, { privileged: true }, { network_mode: 'host' }, { pid: 'host' }, { build: { context: '/etc' } }, { build: { context: 'https://x.example/y.git' } }, { env_file: [{ path: '/etc/passwd' }] }, { cap_add: ['ALL'] }, { provider: { type: 'x' } }]) assert.equal(on(s), 1, JSON.stringify(s));
  assert.equal(on({}, { secrets: { s: { file: '/etc/passwd' } } }), 1); assert.equal(on({}, { volumes: { v: { driver_opts: { type: 'none', o: 'bind', device: '/' } } } }), 1);
});
test('changed containers wait for JP, risky ones are refused', { skip: !hasDocker }, async t => {
  let n = 0; const seen = [], x = await desk(t, [{ id: 1, title: 'A', tags: TAG }], { script: { default: async a => { const f = file(a, 'compose.yml'); if (!n++) { fs.writeFileSync(f, compose('    privileged: true\n')); seen.push(await a.desk('project_up')); fs.writeFileSync(f, compose('    environment: { A: "1" }\n')); await a.desk('project_up'); await sleep(300); throw new Error('aborted'); } seen.push(await a.desk('project_up')); await a.desk('finish', done); } } });
  await push(x, 'compose.yml', () => compose('')); await push(x, 'api/Dockerfile', () => 'FROM scratch\n'); x.e.settings.project.start = [{ name: 'api', folder: 'repos/portal', command: 'docker compose up -d --build', stays: false }]; x.e.settings.project.ports = []; x.e.wire(); const ran = []; x.e.stack.containers = async (i, a) => { ran.push([a[0], JSON.parse(fs.readFileSync(x.e.stack.planFile(i))).services.api.environment]); return { stdout: '' }; };
  x.e.start(); let k = await x.lane(1, 'answer'); assert.match(seen[0].out.content[0].text, /privileged/); assert.match(k.q.text, /containers/); assert.equal(ran.length, 0); await x.e.act('answer', { id: 1, text: YES }); k = await x.lane(1, 'answer', 'review'); assert.deepEqual(ran[0], ['up', { A: '1' }]); assert.match(k.q.text, /deployed/); assert.equal(fs.existsSync(x.e.stack.planFile(0)), false);
});

/* ---- the sandbox itself, where this computer has one ---- */
const boxes = process.platform === 'darwin' || await run('bwrap', ['--ro-bind', '/', '/', 'true']).then(() => true, () => false);
test('package scripts run boxed in', { skip: !boxes }, async t => {
  const home = fs.realpathSync(os.homedir()), base = fs.mkdtempSync(path.join(home, '.aicto-test-')), ws = path.join(base, 'work/1'), other = path.join(base, 'secret.txt'); fs.mkdirSync(ws, { recursive: true }); fs.writeFileSync(other, 'secret'); const box = new Box(path.join(base, 'app')); box.off = false; const cwd = process.cwd(); t.after(async () => { await box.close(); process.chdir(cwd); fs.rmSync(base, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { preinstall: 'node try.cjs' } }));
  fs.writeFileSync(path.join(ws, 'try.cjs'), `const fs=require('fs'),{execFileSync:x}=require('child_process'),o={};const t=(n,f)=>{try{f();o[n]='worked'}catch(e){o[n]='stopped'}};
t('write here',()=>fs.writeFileSync('ok.txt','1'));t('write outside',()=>fs.writeFileSync(${JSON.stringify(path.join(home, '.aicto-evil'))},'1'));t('read outside',()=>fs.readFileSync(${JSON.stringify(other)}));
t('internet',()=>x('curl',['-sSf','-m','5','https://example.com']));t('open',()=>{if(process.platform!=='darwin')throw 1;x('open',['-g','-a','Calculator'])});t('system events',()=>{if(process.platform!=='darwin')throw 1;x('osascript',['-e','tell application "Finder" to get name of home'])});fs.writeFileSync('out.json',JSON.stringify(o));`);
  await box.run('npm', ['install', '--no-audit', '--no-fund', '--foreground-scripts'], { ws, cwd: ws, env: cleanEnv(), timeout: 60000 });
  const o = JSON.parse(fs.readFileSync(path.join(ws, 'out.json'), 'utf8')), leak = fs.existsSync(path.join(home, '.aicto-evil')); fs.rmSync(path.join(home, '.aicto-evil'), { force: true });
  assert.deepEqual(o, { 'write here': 'worked', 'write outside': 'stopped', 'read outside': 'stopped', internet: 'stopped', open: 'stopped', 'system events': 'stopped' }); assert.equal(leak, false);
});
test('a dev server works inside the sandbox', { skip: process.platform !== 'darwin' }, async t => {
  const dir = tmp(), p = await makeProject(dir), box = new Box(path.join(dir, 'app')), cwd = process.cwd(); fs.mkdirSync(box.dir); const s = new Stack(p, box.dir, box); t.after(async () => { await s.down(1); await box.close(); process.chdir(cwd); }); await s.up(1, p.root); assert.equal((await fetch(p.start[0].ready)).status, 200);
});
test('home is closed apart from tools and the ticket', () => {
  const h = fs.realpathSync(tmp()); for (const d of ['.ssh', '.nvm', 'Documents', '.config/gh', 'Library/Application Support/AI CTO/work/1', 'Library/Application Support/AI CTO/work/2', 'Library/Application Support/Other', 'Library/pnpm', '.claude/projects', '.claude/shell-snapshots']) fs.mkdirSync(path.join(h, d), { recursive: true }); fs.writeFileSync(path.join(h, '.zsh_history'), '');
  assert.deepEqual(closed([path.join(h, 'Library/Application Support/AI CTO/work/1')], h).map(p => path.relative(h, p)).sort(), ['.claude/projects', '.config', '.ssh', '.zsh_history', 'Documents', 'Library/Application Support/AI CTO/work/2', 'Library/Application Support/Other']);
  for (const c of ['cat .env', 'cat .e?v', 'cat .en*', 'cat .[e]nv']) assert.ok(refuse('Bash', { command: c }, { cwd: h, write: h }), c); for (const c of ['npm test', 'ls *.js', 'cat .env.example', 'rg foo src/**/*.ts', 'ls .*']) assert.equal(refuse('Bash', { command: c }, { cwd: h, write: h }), null, c);
});
test('the project\'s own copy on ::1 or 127.0.0.1 is noticed', async t => { const s = http.createServer(), ok = await new Promise(r => { s.once('error', () => r(false)); s.listen(0, '::1', () => r(true)); }); if (!ok) return t.skip('no IPv6 here'); const dir = tmp(), st = new Stack({ ports: [s.address().port], start: [] }, dir, null), c = new AbortController(); let who; await assert.rejects(st.up(1, dir, { signal: c.signal, onWait: w => { who = w; c.abort(); } })); s.close(); assert.equal(who, 'yours'); });
test('GitHub\'s answers to a merge are read right', async () => {
  const mk = (merge, after = {}) => { let n = 0; return new GitHub({ token: 'x', fetch: async (u, o) => { const j = (s, b) => ({ status: s, ok: s < 300, json: async () => b }); if (o.method === 'PUT') return j(merge[0], { message: merge[1] }); if (/pulls\/1$/.test(u)) return j(200, { state: 'open', head: { sha: 's' }, mergeable: true, title: 't', ...(n++ ? after : {}) }); return j(200, { allow_squash_merge: true }); } }); };
  assert.match((await mk([409, 'Head branch was modified']).merge('a/b', 1, 's')).refused, /after the demo/); assert.equal((await mk([405, 'Pull Request is not mergeable'], { mergeable: false }).merge('a/b', 1, 's')).conflict, true); assert.match((await mk([405, 'At least 1 approving review is required']).merge('a/b', 1, 's')).refused, /another person/);
  assert.ok(isNet(Object.assign(new Error('x'), { status: 502 }))); assert.ok(isNet(new Error('fatal: unable to access: Could not resolve host: github.com'))); assert.equal(isNet(new Error('boom')), false);
});
