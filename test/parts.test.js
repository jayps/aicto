import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refuse, sensitive, redact, keepable, SENSITIVE_DEFAULT } from '../src/engine/guard.js';
import { Board, parseBoardUrl } from '../src/engine/board.js';
import { GitHub, parseRemote } from '../src/engine/github.js';
import { parseCommand } from '../src/engine/stack.js';
import { stripHtml } from '../src/engine/util.js';

test('agents stay in their folder', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'g-')), o = { cwd: d, write: d }, no = (t, i) => assert.ok(refuse(t, i, o), JSON.stringify(i)), yes = (t, i) => assert.equal(refuse(t, i, o), null, JSON.stringify(i)); fs.symlinkSync('/etc', path.join(d, 'link'));
  yes('Write', { file_path: 'a.js' }); yes('Edit', { file_path: path.join(d, 'x/y.ts') }); no('Write', { file_path: '/etc/hosts' }); no('Write', { file_path: '../b' }); no('Write', { file_path: 'link/hosts' }); no('Read', { file_path: 'link/hosts' }); no('Read', { file_path: '.env' }); no('Read', { file_path: 'a/.env.local' }); yes('Read', { file_path: '.env.example' }); no('Write', { file_path: '.git/hooks/pre-commit' }); no('Read', { file_path: '~/.ssh/id_rsa' });
  for (const c of ['git push', 'git -C x push origin', 'cd a && gh pr merge 1', 'docker ps', 'az login', 'cat .env', 'security find-generic-password -s x', 'npm test; sudo rm x', 'git remote set-url origin x']) no('Bash', { command: c });
  for (const c of ['npm test', 'git diff', 'git merge origin/main', 'npx tsc --noEmit', 'grep -r azure src', 'cat .env.example']) yes('Bash', { command: c }); no('Bash', { command: 'ls', dangerouslyDisableSandbox: true }); assert.ok(refuse('Bash', { command: 'ls' }, { cwd: d })); fs.rmSync(d, { recursive: true });
});
test('what always comes to JP', () => {
  const hot = f => sensitive([f], SENSITIVE_DEFAULT).length === 1; for (const f of ['.github/workflows/ci.yml', 'infra/main.tf', 'src/auth/Login.tsx', 'app/settings.py', 'Dockerfile', 'api/permissions.py', '.env.production']) assert.ok(hot(f), f); for (const f of ['src/users/List.tsx', 'README.md', 'docs/deploy.md', 'src/date.ts']) assert.ok(!hot(f), f); assert.equal(sensitive(['.github/workflows/x.yml', 'src/auth.ts'], '').length, 1);
});
test('secrets and people stay out', () => {
  assert.equal(redact('postgres://u:hunter22@db/x').includes('hunter22'), false); assert.equal(redact('token = abcdefgh12345'), '[hidden]'); assert.ok(keepable('Changing the maps key affects the portal and the mobile site.')); assert.ok(keepable('MAPS_KEY is read by both apps when they start.'));
  for (const s of ['Mail naledi@example.com', 'Call +27 82 555 0100', 'Ask Naledi about it', 'password: hunter2222', 'ID 8001015009087', 'Server 10.2.3.4']) assert.ok(!keepable(s, { names: ['Naledi'] }), s);
});
test('board address', () => { assert.deepEqual(parseBoardUrl('https://dev.azure.com/acme/My%20Project/_boards/board/t/Team%20A/Stories/?x=1'), { org: 'acme', project: 'My Project', team: 'Team A', level: 'Stories' }); assert.equal(parseBoardUrl('https://acme.visualstudio.com/P/_boards/board/t/T/Stories').org, 'acme'); assert.throws(() => parseBoardUrl('https://example.com/a/b/_boards')); assert.throws(() => parseBoardUrl('hello')); });
test('commands from the project never reach a shell', () => { assert.deepEqual(parseCommand('CI=1 docker compose up -d --build'), { cmd: 'docker', args: ['compose', 'up', '-d', '--build'], env: { CI: '1' } }); for (const c of ['rm -rf /', 'npm ci && curl x', 'docker run x', 'npm start $(x)', 'bash -c x']) assert.throws(() => parseCommand(c), c); });
test('small things', () => { assert.equal(stripHtml('<div>A&nbsp;b</div><ul><li>c</li></ul>'), 'A b\n\n- c'); assert.equal(parseRemote('git@github.com:a/b.git'), 'a/b'); assert.equal(parseRemote('https://github.com/a/b'), 'a/b'); assert.equal(parseRemote('https://gitlab.com/a/b'), null); });
test('reading and changing the board', async () => {
  const seen = [], json = (b, s = 200) => new Response(JSON.stringify(b), { status: s }); let rev = 3;
  const f = async (u, o) => { seen.push([o.method, u, o.body && JSON.parse(o.body)]); if (u.includes('connectionData')) return json({ authenticatedUser: { id: 'me', providerDisplayName: 'JP' } }); if (u.includes('/boards/b1')) return json({ fields: { columnField: { referenceName: 'WEF_X_Kanban.Column' } }, columns: [{ name: 'Next up', columnType: 'incoming', stateMappings: { 'User Story': 'New' } }, { name: 'On staging', columnType: 'inProgress', stateMappings: { 'User Story': 'Active' } }] }); if (u.includes('_apis/work/boards')) return json({ value: [{ id: 'b1', name: 'Stories' }] }); if (u.includes('wiql')) return json({ workItems: [{ id: 5 }] }); if (u.includes('workitemsbatch')) return json({ value: [{ id: 5, rev, fields: { 'System.Title': 'T', 'System.Tags': 'x; Ready for Claude', 'System.BoardColumn': 'Next up', 'System.State': 'New', 'System.WorkItemType': 'User Story' } }] }); if (u.includes('/updates')) return json({ value: [{ revisedBy: { id: 'other', displayName: 'Sipho' }, fields: { 'System.Tags': { newValue: 'ready-for-claude' } } }, { revisedBy: { id: 'me' }, fields: { 'System.Title': {} } }] }); if (o.method === 'PATCH') { if (rev === 3) { rev = 4; return json({ message: 'changed' }, 412); } return json({ id: 5, rev: 5, fields: { 'System.Title': 'T' } }); } return json({}); };
  const b = new Board({ org: 'o', project: 'p q', team: 't', level: 'Stories', pat: 'x', fetch: f }); await b.connect(); const [i] = await b.inColumns(["It's"], ''); assert.match(seen.find(s => s[1].includes('wiql'))[2].query, /IN \('It''s'\)/); assert.deepEqual(i.tags, ['x', 'Ready for Claude']); assert.deepEqual(await b.taggedByMe(5, 'ready-for-claude'), { mine: false, by: 'Sipho' });
  await b.move(5, 'On staging'); const p = seen.filter(s => s[0] === 'PATCH'); assert.equal(p.length, 2); assert.deepEqual(p[1][2], [{ op: 'test', path: '/rev', value: 4 }, { op: 'add', path: '/fields/System.State', value: 'Active' }, { op: 'add', path: '/fields/WEF_X_Kanban.Column', value: 'On staging' }]);
});
test('merging only the exact version', async () => {
  const mk = (pr, put = [200, { sha: 'm' }]) => { const calls = []; const g = new GitHub({ token: 't', fetch: async (u, o) => { calls.push([o.method, o.body && JSON.parse(o.body)]); if (o.method === 'PUT') return new Response(JSON.stringify(put[1]), { status: put[0] }); return new Response(JSON.stringify(u.endsWith('/pulls/1') ? pr : { allow_squash_merge: true })); } }); return [g, calls]; }, ok = { state: 'open', head: { sha: 'a' }, title: 'T', mergeable: true };
  let [g, c] = mk(ok); assert.deepEqual(await g.merge('o/r', 1, 'a'), { sha: 'm' }); assert.equal(c.at(-1)[1].sha, 'a'); [g, c] = mk({ ...ok, head: { sha: 'b' } }); assert.ok((await g.merge('o/r', 1, 'a')).refused); assert.ok(!c.some(x => x[0] === 'PUT')); [g] = mk({ ...ok, mergeable: false }); assert.ok((await g.merge('o/r', 1, 'a')).conflict); [g] = mk(ok, [405, { message: 'At least 1 approving review is required' }]); assert.match((await g.merge('o/r', 1, 'a')).refused, /another person/);
});
