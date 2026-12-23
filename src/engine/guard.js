import path from 'node:path';
import fs from 'node:fs';
import { home, inside } from './util.js';

/* What agents may never touch, and what always comes to JP first. The agent is told these rules too,
   but nothing here depends on the agent following them. */

export const SENSITIVE_DEFAULT = `.github/
Dockerfile
docker-compose
compose.yml
compose.yaml
*.tf
*.bicep
k8s/
helm/
deploy
auth
permission
security
login
middleware
settings.py
.env`;

/** Patterns are plain words, folder names ending in /, or *.ext. A plain word matches anywhere in a path. */
export function sensitive(files, patterns) {
  const list = String(patterns || '').split('\n').map(s => s.trim().toLowerCase()).filter(Boolean);
  // The deployment and secrets floor holds even if the box on the Rules page is emptied.
  // So do files that run programs on JP's own Mac when JP opens or installs the project.
  for (const must of ['.github/', '.env', 'dockerfile', 'docker-compose', 'compose.yml', 'compose.yaml', 'compose.override', '*.tfvars', '.claude/', '.mcp.json', '.husky/', '.vscode/', '.npmrc', '.yarnrc', '.pnpmfile', '.gitmodules']) if (!list.includes(must)) list.push(must);
  return files.filter(f => {
    const l = f.toLowerCase();
    if (/\.(md|txt)$/.test(l) && !/(^|\/)\.(github|claude)\//.test(l)) return false;
    return list.some(p => p.startsWith('*.') ? l.endsWith(p.slice(1)) : p.endsWith('/') ? ('/' + l).includes('/' + p) : l.includes(p));
  });
}

const ENV = /(^|\/)\.env(\.(?!example$|sample$|template$)[^/]*)?$/i;
const SECRET_FILE = /(^|\/)(\.npmrc|\.pypirc|\.netrc|id_[a-z0-9]+|[^/]*\.(pem|key|p12|pfx)|credentials(\.json)?|secrets?\.(json|ya?ml))$/i;
export const isSecretFile = p => ENV.test(p) || SECRET_FILE.test(p);

/* Everything in JP's home folder is closed to programs an agent runs, apart from the tools they need (below) and the
   ticket's own folder. New things JP keeps there are closed too, without anyone having to think of them. */
const TOOLS = ['.nvm', '.fnm', '.volta', '.asdf', '.nodenv', '.n', '.bun', '.deno', '.pyenv', '.rbenv', '.rustup', '.cargo/bin', '.local', '.yarn', '.pnpm', '.tool-versions', '.nvmrc', '.node-version', '.zshenv', '.claude/shell-snapshots', '.claude/session-env',
  'Library/pnpm', 'Library/Python', 'Library/Frameworks', 'Library/Application Support/fnm', 'Library/Application Support/Volta'];
export function closed(keep = [], base = home) {
  const open = [...TOOLS.map(t => path.join(base, t)), ...keep.map(real)], out = [], top = real(base);
  const walk = d => { let l = []; try { l = fs.readdirSync(d); } catch { return; } for (const n of l) { const p = path.join(d, n), under = o => inside(p, o) || inside(path.join(top, path.relative(base, p)), o); if (open.includes(p) || open.some(o => o === path.join(top, path.relative(base, p)))) continue; if (open.some(under)) walk(p); else out.push(p); } };
  walk(base); return out;
}

const COMMANDS = /(^|[;&|(`\s])(git\s+(-\S+\s+(\S+\s+)?)*(push|remote|credential|config)|gh|az|aws|gcloud|kubectl|helm|terraform|docker|docker-compose|security|osascript|open|launchctl|claude|ssh|scp|rsync|sudo|pbpaste|defaults)(\s|$)/;

const pathsIn = i => [i?.file_path, i?.path, i?.notebook_path].filter(p => typeof p === 'string');

/** Decide one tool call. Returns a reason to refuse, or null. `write` is the only folder an agent may change. */
export function refuse(tool, input, { cwd, read = [], write = null, tools }) {
  if (tools && !tools.some(t => t instanceof RegExp ? t.test(tool) : t === tool)) return 'This tool isn\'t available here.';
  if (tool === 'Bash' || tool === 'Monitor') {
    if (!write) return 'This is a read-only task.';
    const c = String(input?.command || '');
    if (input?.dangerouslyDisableSandbox) return 'Commands always run in the sandbox.';
    if (COMMANDS.test(c)) return 'The app does this step itself: pushing, pull requests, Docker, cloud and system tools. Use the desk tools.';
    if (/\.env\b(?!\.(example|sample|template))|(^|[\s'"/=])\.(e[nv]{0,2}[?*[]|\[e|\?)/.test(c)) return 'Secret files stay closed. Say which variable you need by name instead.';
    return null;
  }
  const changes = ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(tool);
  for (const p of pathsIn(input)) {
    const raw = path.resolve(cwd, p.replace(/^~(?=\/)/, home));
    let full = raw; // follow links, so a link inside the folder can't lead out of it
    for (let d = raw, tail = ''; ; tail = path.join(path.basename(d), tail), d = path.dirname(d)) {
      try { full = path.join(fs.realpathSync(d), tail); break; } catch { if (d === path.dirname(d)) break; }
    }
    if (isSecretFile(full) || isSecretFile(raw)) return 'Secret files stay closed. Say which variable you need by name instead.';
    if (changes && (!write || !inside(real(write), full))) return 'You can only change files in this ticket\'s own copy of the code.';
    if (changes && /(^|\/)\.(git|claude)\//.test(full.slice(real(write).length))) return 'That folder is off limits.';
    if (!changes && ![cwd, ...read].some(d => inside(real(d), full))) return 'That is outside this project.';
  }
  if (typeof input?.glob === 'string' && /\.env/.test(input.glob)) return 'Secret files stay closed.';
  return null;
}
const real = d => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } };

/* ---- secrets and personal details ---- */

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(sk|pk|rk)[-_](live|test|ant)[-_A-Za-z0-9]{10,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g, /\bAIza[0-9A-Za-z_-]{30,}/g, /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g,
  /\b(AccountKey|SharedAccessKey|sig)=[A-Za-z0-9+/%=]{16,}/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/gi,
  /\b(password|passwd|secret|token|api[_-]?key|client[_-]?secret|connection[_-]?string)\b\s*[:=]\s*["']?[^\s"',;]{6,}/gi,
];
const PERSONAL = [/[\w.+-]+@[\w-]+\.[\w.]+/, /(\+|\b00)\d[\d\s().-]{8,}\d/, /\b0\d{2}[\s-]?\d{3}[\s-]?\d{4}\b/, /\b\d{13}\b/, /\b\d{1,3}(\.\d{1,3}){3}\b/];

/** Values from the project's own .env files, so they can be blanked out wherever they turn up. */
export function envValues(files) {
  const v = new Set();
  for (const f of files) {
    let t; try { t = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const l of t.split('\n')) {
      const m = l.match(/^\s*(?:export\s+)?[\w.]+\s*=\s*(.*?)\s*$/); if (!m) continue;
      const s = m[1].replace(/^(["'])(.*)\1$/, '$2');
      if (s.length >= 8 && !/^(true|false|localhost|development|production|staging|postgres|https?:\/\/(localhost|127\.0\.0\.1)[^@]*)$/i.test(s)) v.add(s);
    }
  }
  return [...v].sort((a, b) => b.length - a.length);
}
export function redact(x, values = []) {
  if (typeof x === 'string') {
    for (const v of values) if (x.includes(v)) x = x.split(v).join('[hidden]');
    for (const r of SECRETS) x = x.replace(r, '[hidden]');
    return x;
  }
  if (Array.isArray(x)) return x.map(y => redact(y, values));
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, k === 'data' && x.type === 'base64' ? y : redact(y, values)]));
  return x;
}
/** Is this note safe to keep? When in doubt, no. */
export function keepable(text, { values = [], names = [] } = {}) {
  if (text.length > 400 || redact(text, values) !== text) return false;
  if (PERSONAL.some(r => r.test(text)) || /\b[A-Za-z0-9+/_-]{32,}\b/.test(text)) return false;
  const l = text.toLowerCase();
  return !names.some(n => n.length > 2 && new RegExp(`(^|[^\\p{L}])${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'u').test(l));
}
