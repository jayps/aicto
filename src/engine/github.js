import { run, sleep, clip, NeedsJP } from './util.js';

export function parseRemote(u) {
  const m = String(u).trim().match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Only the app holds this. Agents never see the sign-in, so they can't push or merge. */
export class GitHub {
  constructor({ token, fetch: f = fetch } = {}) { this.fixed = token; this.fetch = f; }
  async token() {
    if (this.fixed) return this.fixed;
    try { return (await run('gh', ['auth', 'token'], { timeout: 15000 })).stdout.trim(); }
    catch (e) { throw new NeedsJP(e.code === 'ENOENT' ? 'The GitHub sign-in tool isn\'t on this Mac. Use an access token instead.' : 'You\'re not signed in to GitHub on this Mac.'); }
  }
  async gitEnv() {
    const basic = Buffer.from('x-access-token:' + await this.token()).toString('base64');
    return { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + basic };
  }
  async api(path, { method = 'GET', body, raw } = {}) {
    const r = await this.fetch('https://api.github.com/' + path, { method, body: body && JSON.stringify(body), headers: { Authorization: 'Bearer ' + await this.token(), Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'aicto' }, signal: AbortSignal.timeout(30000) });
    if (r.status === 401) throw new NeedsJP('GitHub didn\'t accept your sign-in.');
    if (raw) return r.ok ? r.text() : '';
    const j = r.status === 204 ? {} : await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.message || `GitHub answered ${r.status}`), { status: r.status });
    return j;
  }
  async connect(repos) {
    const me = await this.api('user');
    for (const r of repos) {
      const x = await this.api('repos/' + r).catch(e => { throw e.status === 404 ? new NeedsJP(`Your GitHub sign-in can't see ${r}.`) : e; });
      if (!x.permissions?.push) throw new NeedsJP(`Your GitHub sign-in can't change ${r}.`);
    }
    return me.login;
  }
  async openPr(repo, { branch, base, title, body }) {
    const [owner] = repo.split('/');
    const [p] = await this.api(`repos/${repo}/pulls?state=open&head=${encodeURIComponent(owner + ':' + branch)}`);
    if (p) { await this.api(`repos/${repo}/pulls/${p.number}`, { method: 'PATCH', body: { title, body } }); return { number: p.number, url: p.html_url }; }
    const n = await this.api(`repos/${repo}/pulls`, { method: 'POST', body: { title, body, head: branch, base } });
    return { number: n.number, url: n.html_url };
  }
  close(repo, n) { return this.api(`repos/${repo}/pulls/${n}`, { method: 'PATCH', body: { state: 'closed' } }); }
  pr(repo, n) { return this.api(`repos/${repo}/pulls/${n}`); }

  /** pass, wait or fail, for one exact commit */
  async checks(repo, sha) {
    const runs = [];
    for (let page = 1; page < 6; page++) { const r = await this.api(`repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`); runs.push(...r.check_runs); if (r.check_runs.length < 100) break; }
    const st = (await this.api(`repos/${repo}/commits/${sha}/status`)).statuses || [];
    const bad = runs.filter(r => r.status === 'completed' && ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(r.conclusion));
    const badS = st.filter(s => ['failure', 'error'].includes(s.state));
    if (bad.length || badS.length) return { state: 'fail', failed: bad.map(r => ({ name: r.name, job: r.app?.slug === 'github-actions' ? r.id : null })).concat(badS.map(s => ({ name: s.context, job: null }))) };
    if (runs.some(r => r.status !== 'completed') || st.some(s => s.state === 'pending')) return { state: 'wait' };
    return { state: runs.length + st.length ? 'pass' : 'none' };
  }
  async failureText(repo, failed) {
    const out = [];
    for (const f of failed.slice(0, 3)) {
      const t = f.job ? await this.api(`repos/${repo}/actions/jobs/${f.job}/logs`, { raw: true }).catch(() => '') : '';
      out.push(`Check "${f.name}" failed.\n${clip(t.split('\n').map(l => l.replace(/^\S+Z /, '')).filter(l => !/^##\[(group|endgroup)/.test(l)).slice(-80).join('\n'), 8000)}`);
    }
    return out.join('\n\n');
  }
  /** Merge one exact commit. GitHub refuses if the pull request has moved on since JP watched the demo. */
  async merge(repo, n, sha, tries = 0) {
    const p = await this.pr(repo, n);
    if (p.merged) return { sha: p.merge_commit_sha };
    if (p.state !== 'open') return { refused: 'The pull request was closed on GitHub.' };
    if (p.head.sha !== sha) return { refused: 'Someone changed this pull request after the demo was made.' };
    if (p.mergeable === false || p.mergeable_state === 'dirty') return { conflict: true };
    if (p.mergeable === null && tries < 5) { await sleep(2000); return this.merge(repo, n, sha, tries + 1); } // GitHub is still working it out
    const r = await this.api('repos/' + repo);
    const method = r.allow_squash_merge ? 'squash' : r.allow_merge_commit ? 'merge' : 'rebase';
    try {
      const m = await this.api(`repos/${repo}/pulls/${n}/merge`, { method: 'PUT', body: { sha, merge_method: method, ...(method === 'squash' ? { commit_title: `${p.title} (#${n})` } : {}) } });
      return { sha: m.sha };
    } catch (e) {
      if (e.status === 409) return { refused: 'Someone changed this pull request after the demo was made.' };
      if (/base branch was modified/i.test(e.message) && tries < 5) { await sleep(2000); return this.merge(repo, n, sha, tries + 1); }
      if (e.status === 405 && (await this.pr(repo, n)).mergeable === false) return { conflict: true };
      if (e.status === 405 || e.status === 403 || e.status === 422) return { refused: /(approving )?review(s| is| from)? ?(is |are )?required|required review|approving review/i.test(e.message) ? 'GitHub wants another person to review this first.' : `GitHub refused the merge: ${e.message}` };
      throw e;
    }
  }
  /** Follow what runs on main after the merge. In many projects, that is the staging deployment. */
  async deployed(repo, sha, { signal, grace = 180000, limit = 45 * 60000, every = 15000 } = {}) {
    const t0 = Date.now();
    for (;;) {
      const r = (await this.api(`repos/${repo}/actions/runs?head_sha=${sha}&event=push&per_page=50`)).workflow_runs || [];
      const bad = r.find(x => x.status === 'completed' && ['failure', 'timed_out', 'startup_failure'].includes(x.conclusion));
      if (bad) return { state: 'fail', name: bad.name, url: bad.html_url };
      if (r.length && r.every(x => x.status === 'completed')) return { state: r.some(x => x.conclusion === 'cancelled') ? 'slow' : 'ok' }; // cancelled: a newer push took over
      if (!r.length && Date.now() - t0 > grace) return { state: 'none' };
      if (Date.now() - t0 > limit) return { state: 'slow' };
      await sleep(every, signal);
    }
  }
}
