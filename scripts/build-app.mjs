// Builds "AI CTO.app" into this folder, on this Mac, for this Mac.
import { packager } from '@electron/packager';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

if (process.platform !== 'darwin') { console.error('The app is built on a Mac.'); process.exit(1); }
const root = path.resolve(import.meta.dirname, '..'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aicto-build-')), set = path.join(tmp, 'icon.iconset');
fs.mkdirSync(set);
for (const s of [16, 32, 128, 256, 512]) for (const x of [1, 2]) execFileSync('sips', ['-z', s * x, s * x, path.join(root, 'assets/icon.png'), '--out', path.join(set, `icon_${s}x${s}${x > 1 ? '@2x' : ''}.png`)].map(String), { stdio: 'ignore' });
execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(tmp, 'icon.icns')]);
const [out] = await packager({
  dir: root, out: tmp, name: 'AI CTO', platform: 'darwin', arch: process.arch, appBundleId: 'local.jp.aicto', icon: path.join(tmp, 'icon.icns'), asar: false, overwrite: true, prune: true, quiet: true,
  ignore: [/^\/(test|scripts|\.git|dist|README\.md|CLAUDE\.md)($|\/)/, /^\/AI CTO\.app($|\/)/, /^\/.*\.zip$/, /^\/node_modules\/@anthropic-ai\/claude-agent-sdk-(linux|win32)/, /^\/node_modules\/@anthropic-ai\/sandbox-runtime\/vendor\/.*(win|seccomp)/i],
});
const app = path.join(root, 'AI CTO.app'); fs.rmSync(app, { recursive: true, force: true });
execFileSync('ditto', [path.join(out, 'AI CTO.app'), app]);
execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\nDone. "AI CTO" is in ' + root);
if (process.argv.includes('--open')) execFileSync('open', [app]);
