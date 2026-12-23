import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { now, today, clip, run, isNet, Stopped, NeedsJP, home } from './util.js';
import { Store } from './store.js';
import { Board, parseBoardUrl, sameTag } from './board.js';
import { GitHub, parseRemote } from './github.js';
import { Vault } from './repo.js';
import { Claude, PlanLimit } from './claude.js';
import { Stack } from './stack.js';
import { Box } from './box.js';
import { Work } from './work.js';
import { keepable, SENSITIVE_DEFAULT, envValues } from './guard.js';
import * as P from './prompts.js';

export const DEFAULTS = {
  ready: false, project: null, board: null, columns: { watch: [], start: '', review: '', staging: '', tested: '', done: '' }, tag: 'ready-for-claude', area: '', agents: 1, model: '',
  rules: { work: '', stop: '', voice: '', testers: '', inbox: '', files: SENSITIVE_DEFAULT, sites: '' }, inbox: { teams: true, outlook: true, gmail: true }, awake: true, login: false,
};
const OPEN = ['answer', 'suggest', 'queued', 'run', 'review', 'ship', 'mine', 'doing'];
const INBOX = /^mcp__claude_ai_(gmail\w*|microsoft_365\w*|outlook\w*|teams\w*)__(search_threads|get_thread|get_message|chat_message_search|outlook_email_search|read_resource|teams_list_chats|teams_list_channels|teams_list_teams|teams_list_channel_messages|get_me)$/i;
const LINKS = ['outlook.office.com', 'outlook.office365.com', 'outlook.live.com', 'teams.microsoft.com', 'teams.cloud.microsoft', 'mail.google.com'];
export const safeLink = u => { try { const x = new URL(u); return x.protocol === 'https:' && !x.username && LINKS.includes(x.hostname) ? x.href : null; } catch { return null; } };

/** Everything the app does, without the window. The window only shows `snapshot()` and calls `act()`. */
export class Engine extends EventEmitter {
  constructor({ dir, sdk, browser = null, secrets = null, board, github, notify = () => {}, wait = {} }) {
    super();
    fs.mkdirSync(dir, { recursive: true });
    this.dir = dir; this.store = new Store(path.join(dir, 'aicto.db')); this.box = new Box(dir); this.claude = new Claude(sdk, this.box); this.browser = browser; this.keys = secrets; this.notify = notify;
    this.fake = { board, github }; this.wait = { poll: 60000, inbox: 30 * 60000, noChecks: 90000, checks: 20000, deploy: {}, retry: 60000, ...wait };
    const s = this.store.get('app', 'settings') || {};
    this.settings = { ...DEFAULTS, ...s, rules: { ...DEFAULTS.rules, ...s.rules }, columns: { ...DEFAULTS.columns, ...s.columns }, inbox: { ...DEFAULTS.inbox, ...s.inbox } };
    this.flags = this.store.get('app', 'flags') || { paused: false, limitUntil: 0, inboxAt: 0, never: [] };
    this.tickets = new Map(this.store.all('ticket').map(t => [t.id, t]));
    this.items = new Map(this.store.all('item').map(i => [i.id, i]));
    this.jobs = new Map(); this.problems = {}; this.work = new Work(this); this.thinking = new Set();
    if (this.settings.project) this.wire();
  }
  wire() {
    this.github = this.fake.github || new GitHub({ token: this.keys?.get('github') });
    this.vault = new Vault(path.join(this.dir, 'vault'), this.github);
    this.stack = new Stack(this.settings.project, this.dir, this.box);
    if (this.settings.board) this.board = this.fake.board || new Board({ ...this.settings.board, pat: this.keys?.get('devops') });
  }

  /* ---- keeping and showing state ---- */
  save(t) { this.tickets.set(t.id, t); this.store.put('ticket', t.id, t); this.changed(); }
  drop(t) { this.tickets.delete(t.id); this.store.del('ticket', t.id); this.changed(); }
  saveSettings() { this.store.put('app', 'settings', this.settings); this.changed(); }
  saveFlags() { this.store.put('app', 'flags', this.flags); this.changed(); }
  changed() { if (!this.due) this.due = setTimeout(() => { this.due = null; this.emit('change', this.snapshot()); }, 60); }
  log(kind, title, who, id = null) { const e = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, at: now(), kind, title, who, ticket: id }; this.store.put('event', e.id, e); }
  step(t, step, note) { if (t.step === step && t.note === note) return; t.step = step; t.note = note; this.save(t); }
  problem(k, m) { if (this.problems[k] !== m) { if (m) this.problems[k] = m; else delete this.problems[k]; this.changed(); } }

  snapshot() {
    const view = t => ({ id: t.id, title: t.title, url: t.url, ask: t.ask, criteria: t.criteria, lane: t.lane, who: t.who, step: t.step, note: t.note, since: t.since, at: t.at, round: t.round, q: t.q, fit: t.fit, by: t.by, guide: t.guide, ticks: t.ticks || [], chat: t.chat || [], answers: t.answers || [], said: t.said || [], report: t.report, demo: t.demo, demoRound: t.demoRound, ship: t.ship, block: t.block, prs: (t.run?.repos || []).map(r => ({ url: r.url })).filter(r => r.url), out: t.out, sent: t.sent, order: t.order });
    const since = Date.now() - 8 * 864e5;
    return { settings: this.settings, paused: this.flags.paused, limitUntil: this.flags.limitUntil > Date.now() ? this.flags.limitUntil : 0, problems: this.problems, busy: this.busyWith || null, looked: this.looked, inboxAt: this.flags.inboxAt,
      tickets: [...this.tickets.values()].map(view), items: [...this.items.values()].filter(i => i.lane === 'open'), records: this.store.all('record'), thinking: [...this.thinking],
      events: this.store.all('event').filter(e => Date.parse(e.at) > since).sort((a, b) => b.at.localeCompare(a.at)) };
  }

  /* ---- the clock: nothing for JP to schedule ---- */
  async start() { if (this.timer || !this.settings.ready) return; this.timer = setInterval(() => this.tick(), this.wait.poll); await this.stack.sweep(); if (!this.timer) return; for (const t of this.tickets.values()) if (['run', 'ship'].includes(t.lane)) this.begin(t); this.tick(); }
  async stop() { clearInterval(this.timer); this.timer = null; const all = [...this.jobs.values()]; for (const j of all) j.ctrl.abort(); await Promise.allSettled(all.map(j => j.done)); }
  async close() { await this.stop(); await this.box.close(); clearTimeout(this.due); this.store.close(); }
  get limited() { return this.flags.limitUntil > Date.now(); }
  async tick() {
    if (this.ticking || !this.settings.ready) return; this.ticking = true;
    try { await this.look(); } catch (e) { this.problem('board', e instanceof NeedsJP ? e.message : 'I can\'t reach the board right now. I\'ll keep trying.'); if (!(e instanceof NeedsJP)) console.error('board', e.message); }
    finally { this.ticking = false; }
    if (!this.flags.paused && !this.limited) { this.sort(); this.readInbox(); }
    this.fill();
  }
  /** Start waiting tickets while there is room. */
  fill() {
    if (!this.timer) return; const idle = l => [...this.tickets.values()].filter(t => t.lane === l && !this.jobs.has(t.id));
    for (const t of idle('ship')) if (!(t.retryAt > Date.now())) this.begin(t); // JP approved these, so they go on even while agents are paused
    if (this.flags.paused || this.limited || !this.settings.ready) return;
    for (const t of idle('run')) { t.lane = 'queued'; this.save(t); }
    const busy = [...this.tickets.values()].filter(t => t.lane === 'run' && t.run?.phase !== 'checks').length;
    [...this.tickets.values()].filter(t => t.lane === 'queued' && !this.jobs.has(t.id) && !(t.retryAt > Date.now())).sort((a, b) => !!b.run?.session - !!a.run?.session || a.order - b.order).slice(0, Math.max(0, this.settings.agents - busy)).forEach(t => { t.lane = 'run'; t.since = now(); t.step ??= 0; t.note = 'Reading the ticket'; t.round ||= 1; t.run ||= { phase: 'setup' }; this.save(t); this.begin(t); this.move(t, 'start'); });
  }
  begin(t) {
    if (this.jobs.has(t.id) || (t.lane !== 'ship' && (this.flags.paused || this.limited))) return;
    const ctrl = new AbortController(), job = { ctrl }; this.jobs.set(t.id, job);
    job.done = (async () => {
      try {
        if (t.lane === 'ship') await this.shipping(t, ctrl.signal);
        else { await this.work.run(t, ctrl.signal); if (ctrl.signal.aborted) throw new Stopped(); t.lane = 'review'; t.at = now(); t.run.fails = 0; this.save(t); this.log('demo', t.title, t.who, t.id); this.notify('A demo is ready', t.title, t.id); }
        this.problem('agents', null);
      } catch (e) { this.failed(t, e); }
    })().finally(() => { this.jobs.delete(t.id); this.busy_(); this.fill(); });
    this.busy_();
  }
  busy_() { this.emit('working', this.jobs.size > 0); }
  failed(t, e) {
    if (e instanceof Stopped) return;
    if (e instanceof PlanLimit) return this.limit(e.until);
    console.error(`#${t.id}`, e.message);
    if (isNet(e)) { t.retryAt = Date.now() + this.wait.retry; t.note = 'Waiting for the internet'; if (t.lane === 'run') t.lane = 'queued'; return this.save(t); }
    if (e instanceof NeedsJP) { this.problem('agents', e.message); if (t.lane === 'ship') t.retryAt = Date.now() + this.wait.retry; if (t.lane === 'run') { t.lane = 'queued'; t.retryAt = Date.now() + 10 * this.wait.retry; } return this.save(t); }
    if (t.lane === 'ship') { t.lane = 'review'; t.block = 'Something went wrong while merging. You can approve again.'; return this.save(t); }
    t.run.fails = (t.run.fails || 0) + 1; t.run.error = clip(e.message, 1500);
    if (t.run.fails < 3) { t.lane = 'queued'; t.retryAt = Date.now() + t.run.fails * this.wait.retry; if (/session|conversation/i.test(e.message)) t.run.session = null; this.save(t); setTimeout(() => this.fill(), t.run.fails * this.wait.retry + 500).unref?.(); return; }
    this.ask(t, { kind: 'stuck', text: 'Claude tried three times and is stuck. What now?', why: clip(e.message.split('\n')[0], 200), options: [{ label: 'Try again', detail: 'Start this ticket fresh.', suggested: true }, { label: 'I\'ll take it', detail: 'It moves to your tasks.', suggested: false }] });
  }
  limit(until) {
    this.flags.limitUntil = until; this.saveFlags();
    for (const [id, j] of this.jobs) { const t = this.tickets.get(id); if (t.lane === 'run') { j.ctrl.abort(); t.lane = 'queued'; t.note = 'Waiting for your Claude plan'; this.save(t); } }
    clearTimeout(this.limitTimer); this.limitTimer = setTimeout(() => { this.flags.limitUntil = 0; this.saveFlags(); this.tick(); }, Math.min(until - Date.now() + 5000, 2 ** 31 - 1)); this.limitTimer.unref?.();
  }
  ask(t, q) { t.q = { ...q, at: now(), from: t.lane }; t.lane = 'answer'; this.save(t); this.log('question', t.title, t.who, t.id); this.notify('One question for you', q.text, t.id); }
  async move(t, to) { const c = this.settings.columns[to]; if (!c) return; try { await this.board.move(t.id, c); } catch (e) { this.problem('move', `I couldn't move #${t.id} on the board. ${e instanceof NeedsJP ? e.message : ''}`.trim()); } }

  /* ---- the board ---- */
  async look() {
    const b = this.board; if (!b) return; if (!b.columns) await b.connect();
    const found = await b.inColumns(this.settings.columns.watch, this.settings.area), ids = new Set(found.map(x => x.id));
    const rest = [...this.tickets.values()].filter(t => !ids.has(t.id) && t.lane !== 'closed'), gone = rest.length ? await b.items(rest.map(t => t.id)) : [];
    this.problem('board', null); this.looked = now();
    for (const x of [...found, ...gone]) {
      const old = this.tickets.get(x.id), tag = x.tags.find(s => sameTag(s, this.settings.tag)), watched = ids.has(x.id);
      if (!old && !watched) continue;
      const t = old || { id: x.id, lane: 'new', since: now() }; if (!tag) t.stopped = t.untag = false; else if (t.untag) { await b.dropTag(x.id, tag); t.untag = false; }
      const words = t.words !== x.words, tagged = !!tag !== !!t.tagged;
      Object.assign(t, { title: x.title, url: x.url, ask: x.ask, criteria: x.criteria, order: x.order, tagged: !!tag, tags: x.tags, column: x.column, assignee: x.assignee, creator: x.creator });
      const fresh = ['new', 'answer', 'suggest', 'queued', 'mine', 'other'].includes(t.lane) && !t.run && !t.chat?.length;
      if (tag && (tagged || t.byMe === undefined)) { const r = await b.taggedByMe(x.id, tag); t.byMe = r.mine && !t.stopped; t.by = r.mine ? null : r.by; }
      if (!tag) { t.byMe = undefined; t.by = null; }
      if (fresh && !watched) { this.drop(t); continue; }
      if (fresh && words) { t.words = x.words; t.lane = 'new'; t.q = null; t.guide = null; }
      else if (words) { if (t.words && t.run && ['run', 'queued', 'answer'].includes(t.lane)) this.tell(t, `The ticket has changed on the board. It now says:\n${P.ticketText(t)}`); t.words = x.words; }
      if (t.lane === 'suggest' && t.byMe) this.queue(t);
      if (old && tagged && !tag && ['run', 'queued'].includes(t.lane)) { this.halt(t); t.lane = 'suggest'; t.fit = 'The tag was taken off on the board.'; }
      if (x.assignee && x.assignee.id !== b.me?.id && !t.byMe && ['new', 'mine', 'suggest', 'answer'].includes(t.lane) && !t.run) { t.lane = 'other'; t.why = 'assigned'; }
      else if (t.lane === 'other' && t.why === 'assigned') { t.lane = 'new'; t.why = null; }
      this.save(t);
    }
    for (const t of rest) if (!gone.some(x => x.id === t.id) && !t.run) this.drop(t);
  }
  /** Claude reads the new tickets once and says who can do them. */
  async sort() {
    if (this.sorting) return; const list = [...this.tickets.values()].filter(t => t.lane === 'new').sort((a, b) => a.order - b.order).slice(0, 8); if (!list.length) return;
    this.sorting = true; this.busyWith = 'Reading new tickets'; this.changed();
    try {
      const p = this.settings.project, { data } = await this.claude.run({ cwd: p.root, read: p.repos.map(r => r.path), tools: ['Read', 'Glob', 'Grep'], schema: P.triageSchema, model: 'sonnet', hide: this.work.secrets(), maxTurns: 60,
        system: P.triageSystem(this.settings.rules, this.store.findNotes(list.map(t => t.title + ' ' + t.ask).join(' '), 14), p.name), prompt: `Sort these tickets. Give one entry for each.\n\n${list.map(P.ticketText).join('\n\n')}` });
      for (const v of data.tickets) {
        const t = this.tickets.get(v.id); if (!t || t.lane !== 'new' || !list.includes(t)) continue;
        t.fit = v.fit; t.who = v.verdict === 'claude' ? 'claude' : v.verdict === 'input' ? 'both' : 'you';
        if (v.verdict === 'input' && v.question) { t.q = { kind: 'input', ...v.question, at: now() }; t.lane = 'answer'; if (t.byMe) this.notify('One answer and Claude can start', v.question.text, t.id); }
        else if (v.verdict === 'claude' || v.verdict === 'input') t.byMe ? this.queue(t) : t.lane = 'suggest';
        else if (v.verdict === 'you') { t.lane = 'mine'; t.guide = v.guide || { where: 'Your call', steps: [], hello: 'I\'ve read the ticket. Where would you like to start?', asks: [] }; }
        else { t.lane = 'other'; t.why = 'project'; }
        this.save(t);
      }
      for (const t of list) if (t.lane === 'new') { t.tries = (t.tries || 0) + 1; if (t.tries > 2) { t.lane = 'suggest'; t.who = 'claude'; t.fit = 'I couldn\'t judge this one. Have a look before you tag it.'; } this.save(t); }
      this.problem('claude', null);
    } catch (e) { this.aiTrouble(e); } finally { this.sorting = false; this.busyWith = null; this.changed(); this.fill(); }
    if ([...this.tickets.values()].some(t => t.lane === 'new') && !this.problems.claude && !this.limited) this.sort();
  }
  aiTrouble(e) { if (e instanceof PlanLimit) this.limit(e.until); else { console.error('claude', e.message); this.problem('claude', e instanceof NeedsJP ? e.message : 'Claude didn\'t answer. I\'ll try again shortly.'); } }
  queue(t) { t.lane = 'queued'; t.who ||= 'claude'; t.q = null; t.retryAt = 0; t.note = 'Next in line'; this.save(t); }
  halt(t) { this.jobs.get(t.id)?.ctrl.abort(); }
  tell(t, m) { (t.run ||= { phase: 'setup' }).pending = [...(t.run.pending || []), m]; }

  async shipping(t, signal) {
    const r = await this.work.ship(t, signal);
    if (r.conflict) { await this.work.catchUp(t, signal); t.round++; t.who = t.who || 'claude'; t.lane = 'queued'; t.note = 'Fitting it in with newer work'; this.save(t); this.notify('Not merged yet', `${t.title} clashes with newer work. Claude is fixing it and will show you a new demo.`, t.id); return; }
    if (r.refused) { t.lane = 'review'; t.block = r.refused; t.ship = 0; this.save(t); this.notify('Not merged', r.refused, t.id); return; }
    t.lane = 'staging'; t.at = now(); t.ship = 3; t.block = r.failed || (r.unsure ? 'It\'s merged, but I couldn\'t see a staging deployment on GitHub. Check staging before you ask anyone to test.' : null); this.save(t);
    if (r.failed) this.notify('Staging deployment failed', t.title, t.id); else this.notify(r.unsure ? 'Merged' : 'Live on staging', t.title, t.id);
    this.log('staging', t.title, t.who, t.id); this.record(t, { outcome: t.report.summary[0], did: { claude: t.report.no_demo_because ? 'Built and tested it.' : 'Built it, tested it and recorded the demo.', you: ['Approved the ' + (t.demo ? 'demo' : 'result') + '.', t.round > 1 ? 'Sent it back ' + (t.round === 2 ? 'once' : `${t.round - 1} times`) + ' first.' : ''].filter(Boolean).join(' ') } });
    await this.move(t, 'staging'); await this.work.clean(t); this.learn(t);
  }
  record(t, x) {
    const decisions = [...(t.answers || []).filter(a => a.kind !== 'stuck').map(a => ({ by: 'you', q: a.q, a: a.a })), ...(t.report?.choices || []).map(a => ({ by: 'claude', a }))];
    this.store.put('record', t.id, { id: t.id, date: today(), title: t.title, url: t.url, who: t.who, ask: clip(t.ask, 1500), decisions, demo: t.demo || null, demoRound: t.demoRound, ...x }); this.changed();
  }
  /** Keep what would help next time. Anything that looks secret or personal is dropped, not masked. */
  async learn(t, extra = '') {
    try {
      const { data } = await this.claude.run({ tools: [], schema: P.lessonSchema, model: 'sonnet', system: P.lessonSystem, prompt: `${P.ticketText(t)}\n\n${P.box('result', JSON.stringify({ report: t.report, answers: t.answers, outcome: t.out }))}\n${extra}` });
      this.keep(data.notes, t.id, [t.creator, t.assignee?.name]);
    } catch (e) { if (e instanceof PlanLimit) this.limit(e.until); }
  }
  keep(list, source, names = []) {
    const parts = names.filter(Boolean).flatMap(n => [n, ...n.split(/\s+/)]), values = this.work.secrets();
    for (const n of list || []) if (keepable(n.text, { values, names: parts })) this.store.addNote({ id: `${source || 'p'}-${Math.random().toString(36).slice(2, 9)}`, text: n.text, topics: (n.topics || []).filter(x => keepable(x, { values, names: parts })), source, at: now() });
  }

  /* ---- Teams, Outlook and Gmail: read only ---- */
  async readInbox(force) {
    const on = Object.entries(this.settings.inbox).filter(([, v]) => v).map(([k]) => k);
    if (!on.length || this.reading || (!force && Date.now() - this.flags.inboxAt < this.wait.inbox)) return; this.reading = true; this.changed();
    try {
      const open = [...this.items.values()].filter(i => i.lane === 'open'), from = new Date(Math.max(this.flags.inboxAt ? this.flags.inboxAt - 6 * 36e5 : 0, Date.now() - 7 * 864e5)).toISOString();
      const { data } = await this.claude.run({ connectors: true, tools: ['ToolSearch'], allow: ['ToolSearch', 'StructuredOutput', INBOX], schema: P.inboxSchema, model: 'sonnet', maxTurns: 80, system: P.inboxSystem(this.settings.rules, this.flags.never.slice(-25)),
        prompt: `It is ${new Date().toString()}. Read what came in since ${from} from: ${on.join(', ')}. Teams and Outlook are in the Microsoft 365 tools. Their tools may need to be found with ToolSearch first. Report only the sources you could really read.\n\nAlready on the list:\n${P.box('open', JSON.stringify(open.map(i => ({ key: i.key, source: i.source, action: i.action }))))}` });
      const seen = new Set([...this.items.values()].map(i => i.id));
      for (const x of data.items) { const id = `${x.source}:${x.key}`; if (!on.includes(x.source) || (seen.has(id) && Date.parse(x.at) <= Date.parse(this.items.get(id).at || 0))) continue; const i = { ...x, id, link: safeLink(x.link), lane: 'open', found: now() }; this.items.set(id, i); this.store.put('item', id, i); }
      for (const k of data.settled || []) for (const i of open) if (i.key === k) this.settle(i, 'answered');
      this.flags.inboxAt = Date.now(); this.saveFlags();
      const miss = on.filter(k => !data.read.includes(k)).map(k => ({ teams: 'Teams', outlook: 'Outlook', gmail: 'Gmail' })[k]);
      this.problem('inbox', miss.length ? `I couldn't read ${miss.join(' and ')}. Check that it's connected in your Claude settings, under connectors.` : null);
    } catch (e) { if (e instanceof PlanLimit) this.limit(e.until); else { console.error('inbox', e.message); this.flags.inboxAt = Date.now() - this.wait.inbox + 5 * 60000; this.problem('inbox', e instanceof NeedsJP ? e.message : 'I couldn\'t read your messages. I\'ll try again in a few minutes.'); } }
    finally { this.reading = false; this.changed(); }
  }
  settle(i, how) { i.lane = how; i.doneAt = now(); this.store.put('item', i.id, i); this.changed(); }

  /* ---- what JP can do. Every call from the window lands here ---- */
  async act(name, a = {}) {
    const f = this.acts[name]; if (!f || !Object.hasOwn(this.acts, name)) throw new Error('Unknown action.');
    const t = a.id !== undefined && !String(a.id).includes(':') ? this.tickets.get(+a.id) : null;
    return await f.call(this, a, t) ?? null;
  }
  need(t, ...lanes) { if (!t || !lanes.includes(t.lane)) throw new NeedsJP('That ticket has moved on in the meantime.'); }
  acts = {
    async answer({ text }, t) {
      this.need(t, 'answer'); const v = clip(String(text).trim(), 2000); if (!v) return; const q = t.q, first = v === q.options?.[0]?.label;
      if (q.kind === 'stuck') { if (first) { t.run = { phase: 'setup', branch: t.run.branch, repos: t.run.repos, allowed: t.run.allowed, dock: t.run.dock, old: t.run.old }; this.queue(t); } else if (v === q.options[1].label) { t.lane = 'mine'; t.who = 'you'; t.guide = { where: 'The code', steps: [], hello: 'Claude got stuck on this one. Ask me anything about it.', asks: ['What did Claude try?'] }; this.save(t); } else { this.tell(t, 'JP says: ' + v); t.run.fails = 0; this.queue(t); } return this.fill(); }
      (t.answers ||= []).push({ q: q.text, a: v, at: now(), kind: q.kind }); if (t.who === 'claude') t.who = 'both';
      if (q.gate) { if (first) { t.run.allowed = [...(t.run.allowed || []), ...q.gate]; t.run.phase = 'gate'; } else { this.tell(t, `JP was asked "${q.text}" and answered: ${v}\nThe files in question: ${q.gate.map(x => x.replace(/@\w+$/, '')).join(', ')}. Change the work to match, test again, then call finish.`); t.run.phase = 'author'; } }
      else if (q.clear && first) t.run.phase = 'push';
      else if (t.run) { if (q.dock && first) t.run.dock.ok.push(q.dock); this.tell(t, `JP was asked "${q.text}" and answered: ${v}\nCarry on with that.`); t.run.phase = t.run.phase === 'setup' ? 'setup' : 'author'; }
      if (!t.byMe) { await this.board.addTag(t.id, this.settings.tag).catch(e => this.problem('move', e.message)); t.byMe = true; t.tagged = true; }
      this.queue(t); this.fill();
    },
    async tag({ ids }) { for (const id of ids) { const t = this.tickets.get(+id); if (t?.lane !== 'suggest') continue; if (!t.tagged) await this.board.addTag(t.id, this.settings.tag); t.byMe = true; t.tagged = true; t.stopped = false; t.by = null; if (t.run) t.run.fails = 0; this.queue(t); } this.fill(); },
    async approve(_, t) { this.need(t, 'review'); await this.jobs.get(t.id)?.done; t.lane = 'ship'; t.ship = 0; t.block = null; t.retryAt = 0; this.save(t); this.begin(t); },
    async back({ text }, t) {
      this.need(t, 'review', 'staging'); const v = clip(String(text).trim(), 4000); if (!v) return;
      if (t.run.repos.some(r => r.merged)) { // merged work can't be reopened, so this needs a new branch. Anything not merged yet comes along.
        const old = t.run, branch = `${old.branch.replace(/-r\d+$/, '')}-r${t.round + 1}`, left = old.repos.filter(r => !r.merged);
        for (const r of left) await this.vault.fork(this.work.repo(r.name), old.branch, branch);
        await this.work.clean(t); t.run = { phase: 'setup', branch, allowed: old.allowed, dock: old.dock, old: left.map(r => ({ github: r.github, pr: r.pr })) };
      } else Object.assign(t.run, { phase: 'author', reviews: 0, fixes: 0, fails: 0 });
      t.round++; t.block = null; t.sent = false; (t.said ||= []).push({ me: true, text: v, at: now() }); (t.answers ||= []).push({ q: 'Sent back:', a: v, at: now(), kind: 'back' }); if (t.who === 'claude') t.who = 'both';
      this.tell(t, `JP watched the demo and sent it back: ${v}\nMake the change, test again, record the demo again, then call finish.`); this.queue(t); t.order -= 1e6; this.fill();
    },
    async tellAgent({ text }, t) { this.need(t, 'run', 'queued'); const v = clip(String(text).trim(), 4000); if (!v) return; (t.said ||= []).push({ me: true, text: v, at: now() }); this.tell(t, 'A message from JP: ' + v); this.save(t); },
    async stopTicket(_, t) { this.need(t, 'run', 'queued'); t.stopped = true; t.lane = 'suggest'; const j = this.jobs.get(t.id)?.done; this.halt(t); await j; t.lane = 'suggest'; t.fit = 'You stopped this one. Tag it again when you\'re ready.'; t.byMe = false; t.tagged = false; this.save(t); await this.board.dropTag(t.id, this.settings.tag).catch(() => { t.untag = true; this.save(t); }); this.fill(); },
    async askAbout({ text }, t) { this.need(t, 'review', 'staging'); await this.chatWith(t, text, 'said', `You answer JP's questions about a finished ticket. Short and plain. ${P.PLAIN}\n${P.ticketText(t)}\n${P.box('handover', JSON.stringify(t.report))}`); },
    async chat({ text }, t) {
      this.need(t, 'mine', 'doing'); if (t.lane === 'mine') { t.lane = 'doing'; t.since = now(); }
      const map = [...this.tickets.values()].filter(x => x !== t && OPEN.includes(x.lane)).map(x => `#${x.id} ${x.title}`).join('\n');
      await this.chatWith(t, text, 'chat', P.teachSystem(this.settings.rules, this.store.findNotes(`${t.title} ${t.ask} ${text}`), t, map), true);
    },
    async tick({ step, on }, t) { this.need(t, 'mine', 'doing'); t.ticks = (t.ticks || []).filter(x => x !== step).concat(on ? [step] : []); if (t.lane === 'mine') { t.lane = 'doing'; t.since = now(); } this.save(t); },
    async close({ text }, t) {
      this.need(t, 'mine', 'doing', 'staging'); const v = clip(String(text).trim(), 3000); if (!v) return; const was = t.lane; t.out = v;
      const to = this.settings.columns[was === 'staging' ? 'tested' : 'done']; await this.board.comment(t.id, v); if (to) await this.board.move(t.id, to);
      t.lane = 'closed'; t.at = now(); this.save(t); this.log('closed', t.title, 'you', t.id);
      if (was === 'staging') { const r = this.store.get('record', t.id); if (r) this.store.put('record', t.id, { ...r, outcome: `${r.outcome} ${v}` }); }
      else { this.record(t, { who: 'you', outcome: v, did: { claude: t.chat?.length ? 'Guided you through it.' : '', you: 'Did the work.' } }); this.learn(t, P.box('conversation', clip((t.chat || []).map(m => (m.me ? 'JP: ' : 'Claude: ') + m.text).join('\n'), 20000))); }
    },
    async sent(_, t) { this.need(t, 'staging'); t.sent = true; this.save(t); },
    async pause({ on }) { this.flags.paused = !!on; this.saveFlags(); if (on) for (const [id, j] of this.jobs) { const t = this.tickets.get(id); if (t.lane === 'run') { j.ctrl.abort(); await j.done; t.lane = 'queued'; t.note = 'Paused by you'; this.save(t); } } else this.tick(); },
    async lookNow() { this.flags.inboxAt = 0; await this.tick(); },
    async item({ id, how }) { const i = this.items.get(id); if (!i) return; if (how === 'never') { this.flags.never = [...this.flags.never, `${i.source}: ${i.action}`].slice(-60); this.saveFlags(); } if (how === 'done') { this.log('message', i.action, 'you'); } this.settle(i, how === 'never' ? 'never' : 'done'); },
    async draftReply({ id }) {
      const i = this.items.get(id); if (!i) return;
      const { text } = await this.claude.run({ connectors: true, tools: ['ToolSearch'], allow: ['ToolSearch', INBOX], model: 'sonnet', maxTurns: 25, system: P.replySystem(this.settings.rules), prompt: `Read this conversation again and draft JP's reply.\n${P.box('item', JSON.stringify({ source: i.source, key: i.key, from: i.from, action: i.action, context: i.context }))}` });
      i.reply = text; this.store.put('item', i.id, i); this.changed();
    },
    async ask({ text }) {
      const q = clip(String(text).trim(), 2000); if (!q) return; const s = this.snapshot();
      const brief = { today: today(), paused: s.paused, tickets: s.tickets.filter(t => t.lane !== 'other').map(t => ({ id: t.id, title: t.title, state: t.lane, who: t.who, note: t.note, question: t.lane === 'answer' ? t.q?.text : undefined })), messages: s.items.map(i => ({ from: i.from, action: i.action, due: i.due })), finished: s.records.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 40).map(r => ({ id: r.id, date: r.date, title: r.title, who: r.who, outcome: r.outcome })), happened: s.events.slice(0, 40).map(e => ({ at: e.at, what: e.kind, title: e.title })) };
      const { data } = await this.claude.run({ tools: [], schema: P.askSchema, model: 'sonnet', system: P.askSystem(this.settings.rules), prompt: `${P.box('snapshot', JSON.stringify(brief))}\n\nJP says: ${q}` });
      for (const m of data.messages) { const t = this.tickets.get(m.ticket); if (t && ['run', 'queued'].includes(t.lane)) { (t.said ||= []).push({ me: true, text: m.text, at: now() }); this.tell(t, 'A message from JP: ' + m.text); this.save(t); } }
      return data.reply;
    },
    async writeUp({ from, to }) {
      const r = this.store.all('record').filter(x => x.date >= from && x.date <= to).sort((a, b) => a.date.localeCompare(b.date)); if (!r.length) return 'Nothing was finished in this period.';
      return (await this.claude.run({ tools: [], model: 'sonnet', system: P.writeupSystem(this.settings.rules), prompt: `Period: ${from} to ${to}.\n${P.box('records', JSON.stringify(r.slice(-400).map(x => ({ date: x.date, title: x.title, who: x.who, outcome: clip(x.outcome, 300) }))))}` })).text;
    },
    async settings({ patch }) {
      const s = this.settings, ok = { agents: v => Math.min(3, Math.max(1, v | 0)), tag: v => String(v).trim().replace(/[;,]/g, '').slice(0, 60) || s.tag, area: v => String(v).trim().slice(0, 300), awake: Boolean, login: Boolean, columns: v => ({ ...s.columns, ...v }), inbox: v => ({ ...s.inbox, ...v }), rules: v => ({ ...s.rules, ...Object.fromEntries(Object.entries(v).filter(([k]) => k in DEFAULTS.rules).map(([k, x]) => [k, String(x).slice(0, 8000)])) }) };
      for (const [k, v] of Object.entries(patch || {})) if (ok[k]) s[k] = ok[k](v);
      this.saveSettings(); this.emit('settings', s); if (patch.agents) this.fill(); if (patch.columns || patch.area !== undefined) this.tick();
    },
    /* setting up */
    async setProject({ root }) { this.settings.project = await findRepos(root); this.saveSettings(); this.wire(); return this.settings.project; },
    async setBoard({ url, token }) {
      const at = parseBoardUrl(url); if (token) this.keys?.set('devops', token.trim());
      const b = this.fake.board || new Board({ ...at, pat: this.keys?.get('devops') }), r = await b.connect(); this.board = b; this.settings.board = at;
      const pick = re => r.columns.find(c => re.test(c)) || '', c = this.settings.columns;
      if (!c.watch.length || !c.watch.every(x => r.columns.includes(x))) this.settings.columns = { watch: [pick(/priorit|ready|to ?do|next/i) || r.columns[1] || r.columns[0]], start: '', review: '', staging: '', tested: '', done: pick(/^(done|closed)$/i) };
      this.saveSettings(); this.problem('board', null); return r;
    },
    async setGitHub({ token }) { if (token) this.keys?.set('github', token.trim()); this.wire(); return { login: await this.github.connect(this.settings.project.repos.map(r => r.github)) }; },
    async checkClaude() { const r = await this.claude.run({ prompt: 'Answer with the single word ready.', tools: [], connectors: true, model: 'haiku', maxTurns: 1 }); const s = r.servers.map(x => x.name.toLowerCase()); return { ok: true, gmail: s.some(x => x.includes('gmail')), microsoft: s.some(x => x.includes('microsoft') || x.includes('outlook')) }; },
    async columns() { if (!this.board.columns) await this.board.connect(); return this.board.columns.map(c => c.name); },
    async learnProject() {
      const p = this.settings.project; this.busyWith = 'Getting to know the project'; this.changed();
      try {
        const { data } = await this.claude.run({ cwd: p.root, read: p.repos.map(r => r.path), tools: ['Read', 'Glob', 'Grep'], schema: P.learnSchema, hide: this.work.secrets(), system: P.learnSystem, prompt: P.learnPrompt(p.repos, p.root), maxTurns: 120 });
        const inP = f => { const x = path.normalize(f || '.'); if (path.isAbsolute(x) || x.startsWith('..')) throw new Error('Bad folder'); return x; };
        for (const r of p.repos) { const x = data.repos.find(y => y.name === r.name); if (x) Object.assign(r, { what: x.what, first: x.first, install: x.install || '' }); }
        Object.assign(p, { start: data.start.map(s => ({ ...s, folder: inP(s.folder), ready: /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(s.ready || '') ? s.ready : '' })), ports: data.ports.filter(n => n > 0 && n < 65536), howto: clip(data.howto, 3000) });
        this.saveSettings(); this.wire(); if (!this.store.all('note').length) this.keep(data.lessons, null); return true;
      } finally { this.busyWith = null; this.changed(); }
    },
    async importHistory() { if (!this.board.me) await this.board.connect(); let n = 0; for (const x of await this.board.finished()) if (!this.store.get('record', x.id)) { this.store.put('record', x.id, { id: x.id, date: today(new Date(x.at)), title: x.title, who: 'you', ask: x.ask, decisions: [], did: { claude: '', you: '' }, outcome: 'Finished on the board, before this app existed.', url: this.board.url(x.id), old: true }); n++; } this.changed(); return n; },
    async go() { const s = this.settings; if (!s.project?.repos?.length || !s.board || !s.columns.watch.length) throw new NeedsJP('Finish the steps above first.'); s.ready = true; this.saveSettings(); this.start(); },
  };
  async chatWith(t, text, list, system, web) {
    const v = clip(String(text).trim(), 6000), key = `${t.id}`; if (!v || this.thinking.has(key)) return;
    (t[list] ||= []).push({ me: true, text: v, at: now() }); this.thinking.add(key); this.save(t); const p = this.settings.project;
    try {
      const r = await this.claude.run({ prompt: v, session: t.talk, cwd: p.root, read: p.repos.map(x => x.path), tools: ['Read', 'Glob', 'Grep', ...(web ? ['WebSearch', 'WebFetch'] : [])], web, system, hide: this.work.secrets(), maxTurns: 40 });
      t.talk = r.session; t[list].push({ text: r.text, at: now() });
    } catch (e) { if (e instanceof PlanLimit) this.limit(e.until); if (e.session === undefined || /session|conversation/i.test(e.message)) t.talk = undefined; t[list].push({ text: e instanceof PlanLimit ? 'Your Claude plan has reached its limit for now. Ask me again after it resets.' : e instanceof NeedsJP ? e.message : 'Sorry, I couldn\'t answer just now. Please send that again.', at: now(), error: true }); }
    finally { this.thinking.delete(key); this.save(t); }
  }
}

/** Find the GitHub repositories in a project folder. */
export async function findRepos(root) {
  root = path.resolve(String(root).replace(/^~(?=\/|$)/, home)); if (!fs.existsSync(root)) throw new NeedsJP('I can\'t find that folder.');
  const dirs = [], walk = (d, n) => { if (fs.existsSync(path.join(d, '.git'))) { dirs.push(d); return; } if (n) for (const x of fs.readdirSync(d, { withFileTypes: true })) if (x.isDirectory() && !x.name.startsWith('.') && x.name !== 'node_modules') walk(path.join(d, x.name), n - 1); };
  walk(root, 3); const repos = [];
  for (const d of dirs) {
    const u = await run('git', ['-C', d, 'remote', 'get-url', 'origin']).then(r => r.stdout.trim()).catch(() => ''), github = parseRemote(u); if (!github) continue;
    const base = await run('git', ['-C', d, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).then(r => r.stdout.trim().replace('origin/', '')).catch(() => 'main');
    repos.push({ name: path.basename(d), folder: path.relative(root, d) || '.', path: d, github, base });
  }
  if (!repos.length) throw new NeedsJP('There are no GitHub projects in that folder.');
  return { root, name: path.basename(root), repos };
}
export { envValues };
