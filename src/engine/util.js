import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const home = os.homedir();
export const sleep = (ms, signal) => new Promise((ok, no) => {
  if (signal?.aborted) return no(new Stopped('stopped'));
  const t = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); no(new Stopped('stopped')); }, { once: true });
});
export const now = () => new Date().toISOString();
export const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const hash = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
export const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '') || 'work';
export const clip = (s, n) => (s = String(s ?? ''), s.length > n ? s.slice(0, n) + '\n[cut]' : s);
export const inside = (dir, p) => { const r = path.relative(dir, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

/** Work was stopped on purpose: by JP, by a question for him, or by quitting. */
export class Stopped extends Error { constructor(m = 'stopped') { super(m); this.name = 'Stopped'; } }
/** Something only JP can fix. The message is shown to him, so it is written for him. */
export class NeedsJP extends Error { constructor(m) { super(m); this.name = 'NeedsJP'; } }

/** The internet or a service is away for a moment. Worth waiting for, and never a reason to call a ticket stuck. */
export const isNet = e => e?.status >= 500 || e?.status === 429 || e?.name === 'TimeoutError' || /fetch failed|ENOTFOUND|ECONN(RESET|REFUSED|ABORTED)|ETIMEDOUT|EAI_AGAIN|ould not resolve host|ailed to connect|onnection (timed out|reset|error)|peration timed out|etwork (is unreachable|connection was lost)|early EOF|RPC failed|nable to connect to API/.test(`${e?.message} ${e?.cause?.code || ''}`);

/** Apps opened from the Finder get a bare PATH, so tools from Homebrew go missing. Ask the login shell once. */
export async function fixPath() {
  if (process.platform !== 'darwin') return;
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local/bin')];
  let p = '';
  try { p = (await run(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "::%s::" "$PATH"'], { timeout: 8000 })).stdout.match(/::(.*)::/)?.[1] || ''; } catch { /* the defaults below will do */ }
  process.env.PATH = [...new Set([...p.split(':'), ...(process.env.PATH || '').split(':'), ...extra])].filter(Boolean).join(':');
}

/** Run a program without a shell. Rejects with the last lines of output when it fails. */
export function run(cmd, args = [], { cwd, env, input, timeout = 120000, signal, max = 4e6, ok = [0], group = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Stopped());
    const c = spawn(cmd, args, { cwd, env: env || process.env, stdio: ['pipe', 'pipe', 'pipe'], detached: group });
    const kill = s => { try { group ? process.kill(-c.pid, s) : c.kill(s); } catch { /* gone */ } };
    let out = '', err = '', done = false;
    const end = (f, v) => { if (!done) { done = true; clearTimeout(t); signal?.removeEventListener('abort', stop); f(v); } };
    const stop = () => { kill('SIGTERM'); end(reject, new Stopped()); };
    const t = setTimeout(() => { kill('SIGKILL'); end(reject, new Error(`${cmd} took too long`)); }, timeout);
    signal?.addEventListener('abort', stop, { once: true });
    c.stdout.setEncoding('utf8').on('data', d => { if (out.length < max) out += d; });
    c.stderr.setEncoding('utf8').on('data', d => { if (err.length < max) err += d; });
    c.stdin.on('error', () => {});
    c.on('error', e => end(reject, Object.assign(new Error(e.code === 'ENOENT' ? `${cmd} isn't installed` : e.message), { code: e.code })));
    c.on('close', code => ok.includes(code) ? end(resolve, { stdout: out, stderr: err, code }) : end(reject, Object.assign(new Error(clip((err || out).trim().split('\n').slice(-12).join('\n') || `${cmd} failed`, 2000)), { code, stdout: out, stderr: err })));
    c.stdin.end(input ?? '');
  });
}

export const stripHtml = h => String(h ?? '')
  .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
  .replace(/<li[^>]*>/gi, '\n- ').replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
