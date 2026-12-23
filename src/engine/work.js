import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { now, slug, sleep, clip, home, Stopped } from './util.js';
import { sensitive, envValues } from './guard.js';
import { parseCommand } from './stack.js';
import { cleanEnv } from './claude.js';
import * as P from './prompts.js';

const text = t => ({ content: [{ type: 'text', text: t }] });
const err = t => ({ ...text(t), isError: true });
export const STEPS = ['read', 'build', 'test', 'demo'];

/**
 * Takes one ticket from tag to demo. Every phase is saved before the next begins, so after a crash or a sleep
 * the ticket picks up at the phase it was in:  setup > author > gate > review > push > checks > (JP)
 */
export class Work {
  constructor(engine) { this.e = engine; }
  ws(t) { return path.join(this.e.dir, 'work', String(t.id)); }
  demoDir(t) { return path.join(this.e.dir, 'demos', String(t.id), 'r' + t.round); }
  get project() { return this.e.settings.project; }

  async run(t, signal) {
    const r = t.run, go = p => { r.phase = p; this.e.save(t); };
    for (;;) {
      if (signal.aborted) throw new Stopped();
      if (['review', 'push', 'checks'].includes(r.phase) && r.pending?.length) go('author'); // JP wrote something after the agent had finished
      switch (r.phase) {
        case 'setup': await this.setup(t, signal); go('author'); break;
        case 'author': await this.author(t, signal); go('gate'); break;
        case 'gate': if (await this.gate(t)) go('review'); break;
        case 'review': if (await this.review(t, signal)) go('push'); else go('author'); break;
        case 'push': await this.push(t, signal); go('checks'); break;
        case 'checks': if (await this.checks(t, signal)) return; go('author'); break;
        default: throw new Error('Unknown phase ' + r.phase);
      }
    }
  }

  async setup(t, signal) {
    const ws = this.ws(t), r = t.run;
    r.branch ||= `aicto/${t.id}-${slug(t.title)}`;
    this.e.step(t, 0, 'Getting a fresh copy of the code');
    fs.rmSync(ws, { recursive: true, force: true }); fs.mkdirSync(ws, { recursive: true });
    const { vault, stack, box } = this.e, repos = this.project.repos;
    for (const repo of repos) { await vault.fetch(repo); if (signal.aborted) throw new Stopped(); }
    r.dock ||= { ok: [], risks: [] };
    if (stack.hasContainers) { // how main sets up its containers is what every later setup is compared with
      for (const repo of repos) { await vault.checkout(repo, path.join(ws, repo.folder)); this.settingsFiles(repo, ws); }
      const p = await stack.plan(ws).catch(x => { console.error('containers', x.message); }); if (p) { r.dock.ok.push(p.hash); r.dock.risks.push(...p.risks); }
    }
    const clash = []; let newer = false;
    for (const repo of repos) { const c = await vault.join(repo, r.branch); if (c) { newer = true; clash.push(...c.map(f => path.join(repo.folder, f))); } }
    for (const repo of repos) {
      const dest = path.join(ws, repo.folder); await vault.checkout(repo, dest, r.branch); this.settingsFiles(repo, ws);
      if (repo.install) { const c = parseCommand(repo.install); await box.run(c.cmd, c.args, { ws, cwd: dest, env: cleanEnv(c.env), timeout: 20 * 60000, signal }); }
    }
    if (newer) this.tell(t, clash.length ? `Newer work on main has been merged into your folder, and it clashes with this ticket in: ${clash.join(', ')}. Those files hold conflict markers. Settle them so that both keep working, and leave no markers. Test again, record the demo again, then call finish.` : 'Newer work on main has been merged into your folder. Check that this ticket still works with it.');
  }
  settingsFiles(repo, ws) { const dest = path.join(ws, repo.folder);
      // The project needs its local settings files to run. They're copied for the programs, never shown to an agent.
      for (const f of this.envFiles(repo.path)) { fs.mkdirSync(path.dirname(path.join(dest, f)), { recursive: true }); fs.copyFileSync(path.join(repo.path, f), path.join(dest, f)); }
  }
  /** The project's written guides, for every agent. From JP's own folder, never from a copy an agent could have changed. */
  guideText() { const of = (f, n) => { try { return `\n\n${P.box('guide', `${n}\n${clip(fs.readFileSync(f, 'utf8'), 24000)}`)}`; } catch { return ''; } }; return of(path.join(home, '.claude/CLAUDE.md'), 'JP\'s own guide') + [...new Set([this.project.root, ...this.project.repos.map(r => r.path)])].map(d => of(path.join(d, 'CLAUDE.md'), path.relative(this.project.root, d) || 'the whole project')).join(''); }
  /** A copy of JP's and the project's skills, without the ones that start programs by themselves. */
  skills() {
    const dir = path.join(this.e.dir, 'skills'); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true }); fs.writeFileSync(path.join(dir, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'project', version: '1.0.0', description: 'Skills for this project' }));
    for (const from of [home, this.project.root, ...this.project.repos.map(r => r.path)]) { const d = path.join(from, '.claude/skills'); let l = []; try { l = fs.readdirSync(d); } catch { continue; } for (const n of l) try { if (/^hooks\s*:/m.test(fs.readFileSync(path.join(d, n, 'SKILL.md'), 'utf8').split(/^---\s*$/m)[1] || '')) continue; const to = path.join(dir, 'skills', n); fs.rmSync(to, { recursive: true, force: true }); fs.cpSync(path.join(d, n), to, { recursive: true, dereference: true, filter: s => !/(^|\/)(node_modules|\.git)$/.test(s) }); } catch { /* not a skill */ } }
    return dir;
  }
  guides(ws) { if (this.project.repos.some(r => r.folder === '.')) return; for (const f of ['CLAUDE.md', '.git', '.claude', '.mcp.json']) fs.rmSync(path.join(ws, f), { recursive: true, force: true }); const s = path.join(this.project.root, 'CLAUDE.md'); if (fs.existsSync(s)) fs.copyFileSync(s, path.join(ws, 'CLAUDE.md')); }
  envFiles(dir) {
    const out = [], walk = (d, n) => { for (const x of fs.readdirSync(path.join(dir, d), { withFileTypes: true })) { if (x.isFile() && /^\.env(\.|$)/.test(x.name) && !/example|sample|template/.test(x.name)) out.push(path.join(d, x.name)); else if (x.isDirectory() && n && !/^(\.git|node_modules|\.venv|venv|build|dist)$/.test(x.name)) walk(path.join(d, x.name), n - 1); } };
    try { walk('', 2); } catch { /* the folder moved: setup will say so */ } return out;
  }
  secrets() { return envValues(this.project.repos.flatMap(r => this.envFiles(r.path).map(f => path.join(r.path, f)))); }

  async author(t, signal) {
    const { e } = this, r = t.run, ws = this.ws(t), sdk = e.claude.sdk, hide = this.secrets();
    let done = false, asked = false; const ctrl = new AbortController(), halt = () => ctrl.abort(); signal.addEventListener('abort', halt, { once: true });
    const { tool } = sdk;
    const desk = sdk.createSdkMcpServer({ name: 'desk', version: '1.0.0', alwaysLoad: true, tools: [
      tool('progress', 'Tell JP where you are. One plain sentence, no technical words.', { step: z.enum(['build', 'test', 'demo']), note: z.string().max(160) }, async a => { e.step(t, STEPS.indexOf(a.step), a.note); return text('Noted.'); }),
      tool('ask_jp', 'Stop and ask JP. Only for cost, security, something important beyond the ticket, or a product choice only JP can make.', { about: z.enum(['cost', 'security', 'beyond', 'choice']), question: z.string().max(110), why: z.string().max(200), options: z.array(z.object({ label: z.string().max(40), detail: z.string().max(110), suggested: z.boolean() })).min(2).max(3) }, async a => {
        asked = true; e.ask(t, { kind: 'stopped', about: a.about, text: a.question, why: a.why, options: a.options.map(o => a.about === 'cost' && o.suggested && !/free|no cost|nothing/i.test(o.label + o.detail) ? { ...o, suggested: false } : o) });
        setTimeout(halt, 50); return text('JP has the question. Stop here. You will carry on when JP answers.');
      }),
      tool('project_up', 'Start the project on this Mac so you can test it. Waits if it is in use.', {}, async () => {
        let plan; try { plan = await e.stack.plan(ws); } catch (x) { return err('The container setup has a mistake in it.\n' + clip(x.message, 3000)); }
        if (plan) {
          const new_ = plan.risks.filter(x => !r.dock.risks.includes(x)); if (new_.length) return err(`Containers can't have this here: ${new_.join('; ')}. Undo that change.`);
          if (!r.dock.ok.includes(plan.hash)) { asked = true; e.ask(t, { kind: 'stopped', about: 'security', dock: plan.hash, text: 'This changes the containers the project runs in. Is that OK?', why: 'Claude needs it to test this ticket. For now it would only run on your Mac.', options: [{ label: 'Yes, go ahead', detail: 'Nothing has left your Mac yet.', suggested: false }, { label: 'Do it without that', detail: 'Claude looks for another way.', suggested: false }] }); setTimeout(halt, 50); return text('JP has the question. Stop here. You will carry on when JP answers.'); }
        }
        try { await e.stack.up(t.id, ws, { plan, signal: ctrl.signal, onWait: w => e.step(t, t.step, w === 'yours' ? 'Waiting for your own copy of the project to be closed' : 'Waiting for another ticket to finish testing') }); return text(`Running. ${(this.project.start || []).map(s => s.ready).filter(Boolean).join(' ')}`); }
        catch (x) { if (x instanceof Stopped) throw x; return err(clip(x.message, 4000)); }
      }),
      tool('project_down', 'Stop the project. Do this when you are done testing, so other tickets can use it.', {}, async () => { await e.stack.down(t.id); return text('Stopped.'); }),
      tool('run_in_container', 'Run a command inside one of the project\'s containers, for example its tests. The project has to be up.', { service: z.string(), command: z.string() }, async a => { if (e.stack.owner !== t.id) return err('Start the project first with project_up.'); try { return text(await e.stack.exec(a.service, a.command, { signal: ctrl.signal })); } catch (x) { return err(x.message); } }),
      tool('browser', 'Use the running project like a user. Returns the page text, console errors and a picture of the final screen. A target is a CSS selector or the words on the screen. For "open" it is the address. For "wait" give a target to wait for, or text with milliseconds. For "type" and "choose" put the value in text, for "press" the key.', { steps: z.array(STEP).min(1).max(25) }, async a => this.browse(t, a.steps, null, ctrl.signal)),
      tool('record_demo', 'Record the demo JP will watch. Same steps as the browser tool, each with a caption. Every recording starts signed out and replaces the one before. Steps without a caption, such as signing in, are done but not shown.', { steps: z.array(STEP.extend({ caption: z.string().max(110).optional() })).min(1).max(30) }, async a => { if (!a.steps.some(s => s.caption)) return err('Give at least one step a caption.'); return this.browse(t, a.steps, this.demoDir(t), ctrl.signal); }),
      tool('finish', 'Hand the finished work to JP.', {
        summary: z.array(z.string().max(200)).min(1).max(4).describe('What changed for users. The first line must stand on its own.'),
        criteria: z.array(z.object({ text: z.string().max(140), how: z.string().max(160).describe('How you checked it, in plain words.') })).max(12),
        choices: z.array(z.string().max(200)).max(4).describe('Choices you made that JP may want to know. Leave out technical ones.'),
        commit: z.string().max(100).regex(/^(feat|fix|perf|refactor|docs|test|chore|build|ci|style)(\([\w-]+\))?!?: .+/).describe('Commit title in Conventional Commits form.'),
        testers: z.object({ to: z.string().max(60).describe('Who should test it: a person named in the ticket or in JP\'s rules, otherwise "the person who asked for it".'), message: z.string().max(900).describe('A short, friendly message from JP: it is on staging, two or three things to try, how to report a problem. Plain text, first person.') }),
        no_demo_because: z.string().max(200).optional().describe('Only when nothing about this can be shown on a screen.'),
      }, async a => {
        if (!a.no_demo_because) {
          if (!t.demo?.length || t.demoRound !== t.round) return err('Record the demo first.');
          if (r.shown !== await e.vault.stamp(this.project.repos, ws, r.branch)) return err('The code changed after you recorded the demo. Record it again, so JP sees what will go live.');
        } else t.demo = null;
        if (!await e.vault.touched(this.project.repos, ws)) return err('There are no changes in the code folders yet.');
        t.report = { ...plainSkips(a), at: now() }; done = true; setTimeout(halt, 50); return text('Handed over. You are done, stop here.');
      }),
    ] });
    await this.tidy(t); this.guides(ws); const skills = this.skills(); // fresh each time, so an agent can't leave settings behind for its next run
    const say = (r.pending || []).splice(0); if (r.session && !say.length) say.push('You were interrupted. Carry on from where you were. If everything is ready, call finish.');
    const prompt = r.session ? say.join('\n\n') : P.agentStart(t, this.project) + (say.length ? '\n\n' + say.join('\n\n') : '');
    r.inflight = say; e.save(t);
    try {
      for (let i = 0; i < 3 && !done && !asked; i++) {
        try {
          const x = await e.claude.run({
            prompt: i ? 'You stopped without calling finish or ask_jp. If the work and the demo are ready, call finish now. Otherwise carry on.' : prompt, session: r.session, cwd: ws, write: ws, hide, skills, signal: ctrl.signal,
            system: P.agentSystem(e.settings.rules, e.store.findNotes(`${t.title} ${t.ask}`), this.project.name) + this.guideText(), tools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'Agent', 'TodoWrite', 'WebSearch'], servers: { desk }, model: e.settings.model || undefined,
            nudge: () => { const m = (r.pending || []).splice(0); if (!m.length) return null; e.save(t); return m.join('\n'); }, onSession: id => { if (r.session !== id) { r.session = id; r.inflight = []; e.save(t); } },
          });
          r.session = x.session;
        } catch (x) { if (x.session) r.session = x.session; if (x instanceof Stopped && (done || asked)) break; throw x; }
      }
    } catch (x) {
      if (r.inflight?.length) r.pending = [...r.inflight, ...(r.pending || [])]; // not delivered yet, so keep it for next time
      throw x;
    } finally { r.inflight = []; signal.removeEventListener('abort', halt); await e.stack.down(t.id); e.save(t); }
    if (signal.aborted || asked) throw new Stopped();
    if (!done) throw new Error('The agent stopped before the work was finished.');
  }
  async browse(t, steps, dir, signal) {
    if (this.e.stack.owner !== t.id) return err('Start the project first with project_up.');
    if (!this.e.browser) return err('The test browser isn\'t available.');
    const shown = dir && await this.e.vault.stamp(this.project.repos, this.ws(t), t.run.branch);
    const x = await this.e.browser.go(t.id, steps, { dir, signal });
    if (dir && x.ok) { t.demo = x.steps.filter(s => s.caption && s.frames.length).map(s => ({ caption: s.caption, frames: s.frames })); t.demoRound = t.round; t.run.shown = shown; this.e.save(t); }
    const c = [{ type: 'text', text: `${x.ok ? dir ? 'Recorded. Look at the last screen and record again if it isn\'t clear.' : 'Done.' : x.error}${x.download ? `\nDownloaded: ${x.download}` : ''}${x.errors?.length ? `\nErrors in the console:\n${x.errors.join('\n')}` : ''}\n\n${x.text}` }];
    if (x.image) c.push({ type: 'image', data: x.image, mimeType: 'image/jpeg' });
    return { content: c, isError: !x.ok };
  }

  /** Commit what the agent left behind, then hold back anything that has to come to JP first. Nothing has left this Mac yet. */
  async gate(t) {
    const { e } = this, r = t.run, hot = []; let any = false;
    r.repos ||= [];
    if (t.demo && r.shown !== await e.vault.stamp(this.project.repos, this.ws(t), r.branch)) { this.tell(t, 'Files changed after you recorded the demo. Record it again, then call finish.'); r.phase = 'author'; e.save(t); return false; }
    for (const repo of this.project.repos) {
      await e.vault.commit(repo, path.join(this.ws(t), repo.folder), r.branch, `${t.report.commit}\n\nAB#${t.id}\n`);
      const files = await e.vault.tip(repo, r.branch) ? await e.vault.changed(repo, r.branch) : [], had = r.repos.find(x => x.name === repo.name);
      if (files.length && /^\+(<<<<<<< |>>>>>>> )/m.test(await e.vault.diff(repo, r.branch))) { this.tell(t, 'There are still conflict markers in the code. Settle them, test again, then call finish.'); r.phase = 'author'; e.save(t); return false; }
      if (files.length && !had) r.repos.push({ name: repo.name, github: repo.github });
      any ||= files.length > 0; for (const f of sensitive(files, e.settings.rules.files)) hot.push({ f, key: `${path.join(repo.folder, f)}@${await e.vault.blob(repo, r.branch, f)}` }); // a yes covers this exact content, not the file for good
    }
    if (!any) throw new Error('The agent finished without changing anything.');
    const ask = hot.filter(x => !(r.allowed || []).includes(x.key));
    if (ask.length) {
      const is = re => ask.some(x => re.test(x.f)), what = is(/^\.github\/|deploy|docker|compose\.|\.tf(vars)?$|\.bicep$|k8s|helm/i) ? 'how the project is deployed' : is(/\.env/i) ? 'a settings file that may hold secrets' : is(/\.(claude|husky|vscode)\/|\.mcp\.json|\.(npm|yarn)rc|\.pnpmfile|\.gitmodules/i) ? 'files that run on your own Mac when you work on the project' : 'sign-in or permissions';
      e.ask(t, { kind: 'stopped', about: 'security', gate: ask.map(x => x.key), text: `This changes ${what}. Is that OK?`, why: t.report.summary[0], files: ask.map(x => x.f).slice(0, 8), options: [{ label: 'Yes, go ahead', detail: 'Nothing has left your Mac yet. You still see the demo before it goes live.', suggested: false }, { label: 'Do it without that', detail: 'Claude looks for another way.', suggested: false }] });
      throw new Stopped();
    }
    return true;
  }

  async review(t, signal) {
    const { e } = this, r = t.run; await this.tidy(t);
    e.step(t, 3, 'A second agent is checking the work');
    let d = ''; for (const x of r.repos) d += `\n### ${x.name}\n` + await e.vault.diff(this.repo(x.name), r.branch);
    const { data } = await e.claude.run({ cwd: this.ws(t), tools: ['Read', 'Glob', 'Grep'], hide: this.secrets(), schema: P.reviewSchema, system: P.reviewSystem(e.settings.rules), signal, maxTurns: 60,
      prompt: `${P.ticketText(t)}\n\nAlready agreed with JP:\n${(t.answers || []).map(a => `- ${a.q} ${a.a}`).join('\n') || '- nothing yet'}\n\n${P.box('handover', JSON.stringify(t.report))}\n\n${P.box('change', clip(d, 180000))}\n\nCheck this work.` });
    r.reviews = (r.reviews || 0) + 1;
    if (data.problems.length && r.reviews < 3) { this.tell(t, `Another agent checked your work and found this. Fix what is real, test again, record the demo again if the screen changed, then call finish:\n- ${data.problems.join('\n- ')}`); return false; }
    const stop = [['cost', 'This would cost money. Is that OK?'], ['security', 'This changes something about security. Is that OK?'], ['beyond', 'This does more than the ticket asked. Is that OK?']].find(([k]) => data[k].length);
    if (stop) { e.ask(t, { kind: 'stopped', about: stop[0], clear: true, text: stop[1], why: clip(data[stop[0]].join(' '), 260), options: [{ label: 'Yes, that\'s fine', detail: 'Claude carries on to the demo.', suggested: false }, { label: 'No, leave that out', detail: 'Claude takes that part out.', suggested: false }] }); throw new Stopped(); }
    return true;
  }
  async tidy(t) { for (const r of this.project.repos) await this.e.vault.tidy(r, path.join(this.ws(t), r.folder)); if (!this.project.repos.some(r => r.folder === '.')) fs.rmSync(path.join(this.ws(t), '.git'), { recursive: true, force: true }); }
  repo(name) { return this.project.repos.find(x => x.name === name); }
  tell(t, m) { (t.run.pending ||= []).push(m); this.e.save(t); }

  async push(t) {
    const { e } = this, r = t.run; e.step(t, 3, 'Getting the demo ready for you');
    for (const x of r.repos) {
      const repo = this.repo(x.name); await e.vault.push(repo, r.branch); x.sha = await e.vault.tip(repo, r.branch); r.pushed = true;
      const p = await e.github.openPr(x.github, { branch: r.branch, base: repo.base, title: t.report.commit, body: `${t.report.summary.map(s => '- ' + s).join('\n')}\n\n**How it was checked**\n${t.report.criteria.map(c => `- ${c.text}: ${c.how}`).join('\n') || '- See the demo in AI CTO.'}\n\nAB#${t.id}\n` });
      x.pr = p.number; x.url = p.url; e.save(t);
    }
    for (const o of r.old || []) await e.github.close(o.github, o.pr).catch(() => {}); r.old = [];
    r.checkFrom = Date.now(); await e.move(t, 'review');
  }
  /** GitHub's own checks have to be green before JP is asked to look. */
  async checks(t, signal) {
    const { e } = this, r = t.run;
    for (;;) {
      const s = []; for (const x of r.repos) s.push({ x, ...await e.github.checks(x.github, x.sha) });
      const bad = s.find(y => y.state === 'fail');
      if (bad) {
        r.fixes = (r.fixes || 0) + 1; if (r.fixes > 3) throw new Error('GitHub\'s checks keep failing on this one.');
        this.tell(t, `GitHub's checks failed on ${bad.x.name}. Fix the cause, test again, then call finish.\n${P.box('log', await e.github.failureText(bad.x.github, bad.failed))}`); return false;
      }
      const seen = e.flags.checked ||= {}; for (const y of s) if (y.state === 'pass' && !seen[y.x.github]) { seen[y.x.github] = true; e.saveFlags(); }
      if (s.every(y => y.state === 'pass' || (y.state === 'none' && Date.now() - r.checkFrom > e.wait.noChecks))) { t.block = s.some(y => y.state === 'none' && seen[y.x.github]) ? 'GitHub usually checks this project, but it ran no checks on this change.' : null; return true; }
      if (r.pending?.length) return false;
      e.step(t, 3, 'Waiting for GitHub\'s checks'); await sleep(e.wait.checks, signal);
    }
  }

  /** JP approved. Merge exactly what was in the demo, wait for staging, one repository after the other. */
  async ship(t, signal) {
    const { e } = this, r = t.run;
    const list = [...r.repos].sort((a, b) => !!this.repo(b.name)?.first - !!this.repo(a.name)?.first);
    for (const x of list) {
      if (!x.merged) {
        const m = await e.github.merge(x.github, x.pr, x.sha);
        if (m.refused) return { refused: m.refused };
        if (m.conflict) {
          if (list.some(y => y.merged)) return { refused: `${x.name} clashes with newer work, and the other half is already merged. Send it back and Claude will sort it out.` };
          return { conflict: x.name };
        }
        x.merged = m.sha; t.ship = Math.max(t.ship || 0, 1); e.save(t);
      }
      if (!x.live && !x.broke) {
        t.ship = 2; e.save(t);
        const d = await e.github.deployed(x.github, x.merged, { signal, ...e.wait.deploy });
        if (d.state === 'fail') { x.broke = true; e.save(t);
          if (list.some(y => !y.merged)) return { refused: `Part of this is merged (${list.filter(y => y.merged).map(y => y.name).join(', ')}), but its staging deployment failed (${d.name}). I stopped before merging the rest. Approve again once staging is fixed, or send it back.` };
          return { failed: `The staging deployment failed (${d.name}). The change is merged, but it isn't on staging.`, url: d.url };
        }
        x.live = d.state; e.save(t);
      }
    }
    return { ok: true, unsure: r.repos.some(x => x.live !== 'ok') };
  }
  /** Start again on top of newer work from main. Setup merges it in and tells the agent what clashes. */
  async catchUp(t, signal) { await this.setup(t, signal); t.run.phase = 'author'; this.tell(t, 'JP approved this, but newer work got in the way of the merge. Test the ticket again on top of it, record the demo again, then call finish.'); }
  async clean(t) { await this.e.stack.down(t.id); fs.rmSync(this.ws(t), { recursive: true, force: true }); for (const x of t.run?.repos || []) await this.e.vault.forget(this.repo(x.name) || x, t.run.branch).catch(() => {}); }
}
/* GitHub skips its checks, and the deployment, when a commit message says so. An agent's words may not do that. */
const plainSkips = o => JSON.parse(JSON.stringify(o).replace(/\[(skip ci|ci skip|no ci|skip actions|actions skip)\]|skip-checks\s*:\s*true/gi, ''));
const STEP = z.object({ do: z.enum(['open', 'click', 'type', 'choose', 'press', 'scroll', 'wait']), target: z.string().optional(), text: z.string().optional() });
