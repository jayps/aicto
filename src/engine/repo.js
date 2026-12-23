import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { run } from './util.js';

/* The app keeps its own clean copy of each repository (the vault). Agents work in a separate folder and never
   touch the vault. The app reads the finished files out of that folder and makes the commit itself, so nothing an
   agent leaves in its folder, such as a git hook, can run with JP's rights. */
export class Vault {
  constructor(dir, github) { this.dir = dir; this.github = github; }
  at(r) { return path.join(this.dir, r.name + '.git'); }
  git(r, args, o = {}) { return run('git', ['--git-dir', this.at(r), '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', ...args], { ...o, env: { ...(o.env || process.env), GIT_LFS_SKIP_SMUDGE: '1' } }).then(x => x.stdout.trim()); }

  async fetch(r) {
    const url = `https://github.com/${r.github}.git`;
    if (!fs.existsSync(this.at(r))) {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = this.at(r) + '.new'; fs.rmSync(tmp, { recursive: true, force: true });
      await run('git', ['clone', '--bare', '--no-local', r.path, tmp], { timeout: 600000 });
      fs.renameSync(tmp, this.at(r));
      await this.git(r, ['remote', 'set-url', 'origin', r.remote || url]);
      await this.git(r, ['config', 'user.name', await this.who(r, 'user.name') || 'AI CTO']);
      await this.git(r, ['config', 'user.email', await this.who(r, 'user.email') || 'aicto@localhost']);
    }
    await this.git(r, ['fetch', '--force', '--no-tags', 'origin', `+refs/heads/${r.base}:refs/heads/${r.base}`], { env: await this.github.gitEnv(), timeout: 600000 });
    return this.tip(r, r.base);
  }
  who(r, k) { return run('git', ['-C', r.path, 'config', k]).then(x => x.stdout.trim()).catch(() => ''); }
  tip(r, ref) { return this.git(r, ['rev-parse', '--verify', '--quiet', `refs/heads/${ref}`]).catch(() => null); }

  /** A fresh working folder for an agent, on `branch` if it exists already, otherwise on main. */
  async checkout(r, dest, branch) {
    fs.rmSync(dest, { recursive: true, force: true }); fs.mkdirSync(path.dirname(dest), { recursive: true });
    const from = branch && await this.tip(r, branch) ? branch : r.base;
    await run('git', ['clone', '--quiet', '--no-local', '--no-tags', '--branch', from, this.at(r), dest], { timeout: 600000 });
    if (branch && from === r.base) await run('git', ['-C', dest, 'checkout', '--quiet', '-b', branch]);
  }
  /** Bring newer work from main into `branch`, here in the vault, so nothing depends on an agent doing it right.
      Returns the files that clash. They hold conflict markers, and the app won't push while any are left. */
  async join(r, branch) {
    const at = await this.tip(r, branch), base = await this.tip(r, r.base); if (!at) return null;
    if ((await run('git', ['--git-dir', this.at(r), 'merge-base', '--is-ancestor', base, at], { ok: [0, 1] })).code === 0) return null;
    const x = await run('git', ['--git-dir', this.at(r), 'merge-tree', '--write-tree', '--name-only', '--no-messages', at, base], { ok: [0, 1], timeout: 300000 }), [tree, ...files] = x.stdout.trim().split('\n');
    const sha = await this.git(r, ['commit-tree', tree, '-p', at, '-p', base], { input: `Merge ${r.base}\n` }); await this.git(r, ['update-ref', `refs/heads/${branch}`, sha]);
    return x.code ? files.filter(Boolean) : [];
  }
  /** Git reads settings, and starts programs named in them, from any repository it walks into. So before the app or Claude
      looks at a folder an agent worked in, its own settings are put back and any repository inside it is removed. */
  async tidy(r, work) {
    const g = path.join(work, '.git'); if (!fs.lstatSync(g, { throwIfNoEntry: false })?.isDirectory()) fs.rmSync(g, { force: true });
    else {
      for (const n of ['config', 'config.worktree', 'commondir', 'hooks', 'modules', 'worktrees']) fs.rmSync(path.join(g, n), { recursive: true, force: true });
      fs.writeFileSync(path.join(g, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tlogallrefupdates = true\n${process.platform === 'darwin' ? '\tignorecase = true\n\tprecomposeunicode = true\n' : ''}[remote "origin"]\n\turl = ${this.at(r)}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`, { flag: 'wx' });
    }
    const { stdout } = await run('find', [work, '-mindepth', '2', '-iname', '.git', '-prune', '-print0'], { timeout: 300000 });
    for (const p of stdout.split('\0').filter(Boolean)) fs.rmSync(p, { recursive: true, force: true });
  }
  /** Every file in `work` as one git tree, on top of `parent`. */
  async tree(r, work, parent) {
    await this.tidy(r, work);
    const idx = path.join(os.tmpdir(), 'aicto-' + crypto.randomUUID()), env = { ...process.env, GIT_INDEX_FILE: idx }, links = async () => (await this.git(r, ['ls-files', '-s'], { env })).split('\n').filter(l => l.startsWith('160000')).join('\n');
    try {
      await this.git(r, ['read-tree', parent], { env }); const had = await links();
      await this.git(r, ['--work-tree', work, '-c', 'core.bare=false', '-c', 'core.fsmonitor=false', '-c', 'diff.ignoreSubmodules=all', 'add', '-A', '.'], { env, cwd: work, timeout: 300000 });
      if (await links() !== had) throw new Error('There is another git repository inside the code folder.');
      return await this.git(r, ['write-tree'], { env });
    } finally { fs.rmSync(idx, { force: true }); }
  }
  /** One mark for the exact state of an agent's folders, so a demo and the code it showed stay together. */
  async stamp(repos, ws, branch) { const out = []; for (const r of repos) out.push(await this.tree(r, path.join(ws, r.folder), await this.tip(r, branch) || r.base)); return out.join(' '); }
  /** Turn the files in `work` into a commit on `branch`. Returns null when nothing changed. */
  async commit(r, work, branch, message) {
    const parent = await this.tip(r, branch) || await this.tip(r, r.base), tree = await this.tree(r, work, parent);
    if (tree === await this.git(r, ['rev-parse', parent + '^{tree}'])) return null;
    const sha = await this.git(r, ['commit-tree', tree, '-p', parent], { input: message });
    await this.git(r, ['update-ref', `refs/heads/${branch}`, sha]);
    return sha;
  }
  // Renames count as one file gone and one new, so moving a file can't hide that it left its old place.
  async changed(r, branch) { const o = await this.git(r, ['diff', '--name-only', '--no-renames', '-z', `${r.base}...${branch}`]); return o.split('\0').filter(Boolean); }
  /** The exact content of one file on a branch, as a short mark. */
  blob(r, branch, f) { return this.git(r, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}:${f}`]).catch(() => 'gone'); }
  /** Does this folder differ from main right now, committed or not? */
  async touched(repos, ws) { for (const r of repos) if (await this.tree(r, path.join(ws, r.folder), r.base) !== await this.git(r, ['rev-parse', r.base + '^{tree}'])) return true; return false; }
  diff(r, branch) { return this.git(r, ['diff', '--no-ext-diff', '--no-textconv', '--stat=120', '--patch', `${r.base}...${branch}`, '--', '.', ':(exclude)*lock.json', ':(exclude)*.lock']); }
  async push(r, branch) { await this.git(r, ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], { env: await this.github.gitEnv(), timeout: 300000 }); }
  /** Carry the work on `from` over to a new branch. */
  async fork(r, from, to) { const x = await this.tip(r, from); if (x) await this.git(r, ['update-ref', `refs/heads/${to}`, x]); }
  async forget(r, branch) { await this.git(r, ['update-ref', '-d', `refs/heads/${branch}`]).catch(() => {}); }
}
