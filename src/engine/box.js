import fs from 'node:fs';
import path from 'node:path';
import { closed } from './guard.js';
import { run } from './util.js';

export const SITES = ['registry.npmjs.org', 'registry.yarnpkg.com', 'nodejs.org', 'pypi.org', 'files.pythonhosted.org'];

/* Programs that an agent may have had a hand in (package scripts, dev servers, installs) never run with JP's rights.
   They run in the same sandbox that Claude Code uses for its own commands: they can write only in the ticket's folder,
   can't read the rest of JP's home folder, can't start other apps, and reach only this Mac and the package registries. */
export class Box {
  constructor(dir) { this.dir = dir; this.cache = path.join(dir, 'cache'); this.off = process.platform !== 'darwin'; }
  /** Settings that keep installs inside the app's own folders and away from JP's. */
  get env() {
    fs.mkdirSync(this.cache, { recursive: true }); const none = path.join(this.cache, 'npmrc'); if (!fs.existsSync(none)) fs.writeFileSync(none, '');
    return { npm_config_cache: path.join(this.cache, 'npm'), npm_config_userconfig: none, npm_config_store_dir: path.join(this.cache, 'pnpm'), YARN_CACHE_FOLDER: path.join(this.cache, 'yarn'), PIP_CACHE_DIR: path.join(this.cache, 'pip'), GIT_CONFIG_GLOBAL: '/dev/null', HUSKY: '0', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1', CYPRESS_INSTALL_BINARY: '0' };
  }
  files(ws, read = []) { return { denyRead: closed([ws, this.cache, ...read]), allowWrite: [ws, this.cache] }; }

  /** @returns [program, arguments] to start instead of the plain command. If the sandbox can't start, nothing runs. */
  async wrap(cmd, args, ws) {
    if (this.off) return [cmd, args];
    this.up ||= (async () => {
      const { SandboxManager: m } = await import('@anthropic-ai/sandbox-runtime');
      const x = path.join(this.dir, 'empty'); fs.mkdirSync(x, { recursive: true }); this.was = process.cwd(); process.chdir(x); fs.mkdirSync('/tmp/claude', { recursive: true }); // it guards settings files below the current folder, which must not be the whole disk
      await m.initialize({ network: { allowedDomains: SITES, deniedDomains: [], strictAllowlist: true, allowLocalBinding: true, allowMachLookup: ['com.apple.FSEvents'] }, filesystem: { denyRead: [], allowWrite: [], denyWrite: [] } }); return m;
    })();
    let m; try { m = await this.up; } catch (e) { this.up = null; throw new Error('The sandbox could not start, so nothing was run. ' + e.message); }
    const line = [cmd, ...args].map(a => `'${String(a).replaceAll("'", `'\\''`)}'`).join(' ');
    return ['/bin/bash', ['-c', await m.wrapWithSandbox(line, '/bin/bash', { filesystem: { ...this.files(ws), denyWrite: [] } })]];
  }
  async run(cmd, args, { ws, env, ...o }) { const [c, a] = await this.wrap(cmd, args, ws); return run(c, a, { ...o, env: { ...env, ...this.env }, group: true }); }
  async close() { if (this.up) await (await this.up.catch(() => null))?.reset().catch(() => {}); this.up = null; if (this.was) process.chdir(this.was); this.was = null; }
}
