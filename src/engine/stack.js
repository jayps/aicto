import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { run, sleep, hash, clip, inside, Stopped } from './util.js';
import { cleanEnv } from './claude.js';

/** Commands come from Claude's reading of the project, so only known tools, and never through a shell. */
export function parseCommand(c) {
  if (/[;&|<>`$\n\\]/.test(c)) throw new Error('That command isn\'t allowed: ' + c);
  const a = (c.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(s => s.replace(/^(["'])(.*)\1$/, '$2')), env = {};
  while (/^[A-Z_][A-Z0-9_]*=/.test(a[0] || '')) { const s = a.shift(), i = s.indexOf('='); env[s.slice(0, i)] = s.slice(i + 1); }
  if (!['docker', 'npm', 'yarn', 'pnpm', 'npx'].includes(a[0])) throw new Error('That command isn\'t allowed: ' + c);
  if (a[0] === 'docker' && a[1] !== 'compose') throw new Error('Only docker compose is allowed.');
  return { cmd: a[0], args: a.slice(1), env };
}
/** "compose -f x.yml up -d" in two parts: what picks the setup, and what to do with it. */
function split(args) {
  let i = 1; while (args[i]?.startsWith('-')) i += /^(-f|-p|--(file|project-name|profile|env-file|project-directory|parallel|ansi|progress))$/.test(args[i]) ? 2 : 1;
  return { pre: args.slice(1, i), act: args.slice(i) };
}
const open = (port, host) => new Promise(ok => { const s = net.connect({ port, host }); s.once('connect', () => { s.destroy(); ok(true); }); s.once('error', () => ok(false)); s.setTimeout(800, () => { s.destroy(); ok(false); }); });
const busy = async port => (await Promise.all([open(port, '127.0.0.1'), open(port, '::1')])).some(Boolean);

/** What a container setup could do to this Mac beyond the ticket's own folder. */
export function risksOf(c, ws) {
  const out = [], root = fs.realpathSync(ws), far = p => { if (typeof p !== 'string' || !path.isAbsolute(p)) return false; let q = p; for (let d = p, tail = ''; ; tail = path.join(path.basename(d), tail), d = path.dirname(d)) try { q = path.join(fs.realpathSync(d), tail); break; } catch { if (d === path.dirname(d)) break; } return !inside(root, q); };
  for (const [n, s] of Object.entries(c.services || {})) {
    const say = x => out.push(`${n}: ${x}`);
    for (const v of s.volumes || []) if (v.type === 'bind' && far(v.source)) say('uses ' + v.source);
    for (const k of ['privileged', 'devices', 'cap_add', 'provider', 'security_opt', 'device_cgroup_rules', 'credential_spec', 'volumes_from', 'gpus']) if (s[k] && (s[k] === true || Object.keys(s[k]).length)) say(k);
    for (const k of ['network_mode', 'pid', 'ipc', 'uts', 'userns_mode', 'cgroup']) if (s[k] === 'host') say(k);
    if (typeof s.build?.context === 'string' && (far(s.build.context) || /^(git|ssh|https?):/.test(s.build.context))) say('builds from ' + s.build.context);
    for (const p of Object.values(s.build?.additional_contexts || {})) if (far(p)) say('builds from ' + p);
    if (s.build?.ssh || s.build?.privileged || s.build?.entitlements?.length) say('build rights');
    for (const f of s.env_file || []) if (far(f.path ?? f)) say('reads ' + (f.path ?? f));
  }
  for (const k of ['secrets', 'configs']) for (const [n, s] of Object.entries(c[k] || {})) if (far(s.file)) out.push(`${n}: reads ${s.file}`);
  for (const [n, v] of Object.entries(c.volumes || {})) if (v?.driver_opts && Object.keys(v.driver_opts).length) out.push(`${n}: ${JSON.stringify(v.driver_opts)}`);
  return out;
}

/** The project running on this Mac for tests and demos. The ports are fixed, so one ticket at a time. */
export class Stack {
  constructor(project, dir, box) { this.project = project; this.dir = dir; this.box = box; this.owner = null; this.procs = []; this.file = path.join(dir, 'running.json'); this.logs = path.join(dir, 'logs'); }
  log(s) { return path.join(this.logs, s.name.replace(/[^\w-]/g, '_') + '.log'); } // never in the ticket's folder, where a link could point it anywhere
  note(ws) { fs.writeFileSync(this.file, JSON.stringify({ at: Date.now(), ws, groups: this.procs.map(p => p.pid).filter(Boolean) })); }
  /** After a crash, stop whatever the last run left behind, so it doesn't block the ports. */
  async sweep() {
    let j; try { j = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return; }
    const { stdout } = await run('ps', ['-axo', 'pgid=,etime=']).catch(() => ({ stdout: '' }));
    const age = s => { const [d, t] = s.includes('-') ? s.split('-') : [0, s]; return t.split(':').reduce((a, b) => a * 60 + +b, 0) + d * 86400; };
    for (const g of j.groups) // same group number, and at least as old as our note: it's ours, not a newcomer that got the number
      if (stdout.split('\n').map(l => l.trim().split(/\s+/)).some(([p, e]) => +p === g && age(e) >= (Date.now() - j.at) / 1000 - 10)) try { process.kill(-g, 'SIGTERM'); } catch { /* gone */ }
    await this.stopContainers(); fs.rmSync(this.file, { force: true });
  }

  /* Containers can reach far more of this Mac than an agent may. So the app works out the whole setup itself, compares it
     with the one on main, and starts exactly the setup it compared, whatever the files in the folder say by then. */
  steps(ws) {
    const seen = new Map();
    return (this.project.start || []).map(s => { const p = { s, ...parseCommand(s.command), cwd: path.join(ws, s.folder) }; if (p.cmd !== 'docker') return p; Object.assign(p, split(p.args)); const k = JSON.stringify([s.folder, p.pre, p.env]); if (!seen.has(k)) seen.set(k, seen.size); return { ...p, setup: seen.get(k) }; });
  }
  get hasContainers() { return (this.project.start || []).some(s => /(^|\s)docker\s/.test(s.command)); }
  planFile(n) { return path.join(this.dir, `containers-${n}.json`); }
  async plan(ws) {
    if (!this.hasContainers) return null; const setups = [], risks = []; let all = '';
    for (const p of this.steps(ws)) {
      if (p.setup === undefined || setups[p.setup]) continue;
      const { stdout } = await run('docker', ['compose', ...p.pre, 'config', '--format', 'json', '--no-env-resolution'], { cwd: p.cwd, env: cleanEnv({ COMPOSE_PROJECT_NAME: 'aicto', ...p.env }) }), c = JSON.parse(stdout);
      setups[p.setup] = stdout; risks.push(...risksOf(c, ws)); all += stdout;
      for (const s of Object.values(c.services || {})) if (s.build) { all += s.build.dockerfile_inline || ''; try { all += fs.readFileSync(path.resolve(s.build.context, s.build.dockerfile || 'Dockerfile'), 'utf8'); } catch { all += '?'; } }
    }
    return { setups, risks, hash: hash(all) };
  }
  containers(n, args, o) { return run('docker', ['compose', '-f', this.planFile(n), '-p', 'aicto', ...args], { cwd: this.dir, env: cleanEnv(), ...o }); }
  async stopContainers() { for (let n = 0; fs.existsSync(this.planFile(n)); n++) { await this.containers(n, ['down', '--volumes', '--remove-orphans'], { timeout: 180000 }).catch(() => {}); fs.rmSync(this.planFile(n), { force: true }); } }

  /** @returns 'up', 'waiting' (another ticket has it) or 'yours' (JP has it running) */
  async up(key, ws, { signal, onWait, plan } = {}) {
    for (;;) {
      if (this.owner === key) return 'up';
      if (!this.owner) {
        const taken = [];
        for (const p of this.project.ports || []) if (await busy(p)) taken.push(p);
        if (!taken.length && !this.owner) { this.owner = key; break; }
        onWait?.('yours');
      } else onWait?.('other');
      await sleep(8000, signal);
    }
    try {
      this.note(ws); fs.mkdirSync(this.logs, { recursive: true });
      plan?.setups.forEach((s, n) => fs.writeFileSync(this.planFile(n), s, { mode: 0o600 }));
      for (const p of this.steps(ws)) {
        const { s } = p, env = cleanEnv({ BROWSER: 'none', CI: s.stays ? undefined : 'true', ...p.env });
        if (p.setup !== undefined) await this.containers(p.setup, p.act, { timeout: 15 * 60000, signal });
        else if (s.stays) {
          const [c, a] = await this.box.wrap(p.cmd, p.args, ws), log = fs.openSync(this.log(s), 'w');
          const q = spawn(c, a, { cwd: p.cwd, env: { ...env, ...this.box.env }, detached: true, stdio: ['ignore', log, log] }); q.on('error', () => {}); fs.closeSync(log); this.procs.push(q); this.note(ws);
        } else await this.box.run(p.cmd, p.args, { ws, cwd: p.cwd, env, timeout: 15 * 60000, signal });
        if (s.ready) await this.ready(s, signal);
      }
      return 'up';
    } catch (e) { await this.down(key); throw e; }
  }
  async ready(s, signal) {
    for (let i = 0; i < 180; i++) {
      if (signal?.aborted) throw new Stopped();
      try { const r = await fetch(s.ready, { signal: AbortSignal.timeout(4000), redirect: 'manual' }); if (r.status < 500) return; } catch { /* not yet */ }
      await sleep(1500, signal);
    }
    let log = ''; try { log = clip(fs.readFileSync(this.log(s), 'utf8').slice(-3000), 3000); } catch { /* none */ }
    throw new Error(`${s.name} didn't start. ${log}`);
  }
  /** Run a command inside one of the project's containers. */
  async exec(service, command, { signal } = {}) {
    if (!/^[\w-]+$/.test(service)) throw new Error('No such service.'); let n = 0;
    for (;; n++) { if (!fs.existsSync(this.planFile(n))) throw new Error(n ? 'No such service.' : 'This project has no containers.'); if (JSON.parse(fs.readFileSync(this.planFile(n), 'utf8')).services?.[service]) break; }
    const r = await this.containers(n, ['exec', '-T', service, 'sh', '-c', command], { timeout: 20 * 60000, signal, ok: Array.from({ length: 256 }, (_, i) => i) });
    return `Exit code ${r.code}\n${clip((r.stdout + '\n' + r.stderr).trim().slice(-14000), 14000)}`;
  }
  async down(key) {
    if (this.owner !== key) return;
    for (const p of this.procs) { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* gone */ } }
    this.procs = []; await this.stopContainers(); fs.rmSync(this.file, { force: true }); this.owner = null;
  }
}
