/* Opens the real window on the samples and takes one ticket from start to staging. Needs playwright-core, which only the
   check on GitHub installs. Pictures go to the folder "pictures". */
import { _electron } from 'playwright-core';
import electron from 'electron';
import fs from 'node:fs';
fs.mkdirSync('pictures', { recursive: true });
const app = await _electron.launch({ executablePath: electron, args: ['.', '--sample'] }); app.process().stderr.on('data', d => process.stdout.write(d)); app.process().stdout.on('data', d => process.stdout.write(d));
const p = await app.firstWindow(), bad = []; p.on('pageerror', e => bad.push(e.message));
const shot = n => p.screenshot({ path: `pictures/${n}.png` }), go = async h => { await p.evaluate(h => { location.hash = h; }, h); await p.waitForTimeout(400); };
const lane = id => p.evaluate(id => S.tickets.find(t => t.id === id)?.lane, id), until = async (id, l) => { for (let i = 0; i < 90; i++) { if (await lane(id) === l) return; await p.waitForTimeout(500); } throw new Error(`#${id} is ${await lane(id)}, not ${l}: ${await p.evaluate(id => JSON.stringify([S.tickets.find(t => t.id === id), S.problems]), id)}`); };
try {
  await p.waitForSelector('.opt', { timeout: 30000 }); await until(4168, 'review'); await shot('home');
  const frames = await p.evaluate(() => S.tickets.find(t => t.id === 4168).demo.flatMap(s => s.frames).length); if (frames < 3) throw new Error('The demo has no pictures.');
  await go('t-4168'); await shot('review'); await p.click('[data-a=approve]'); await until(4168, 'staging'); await shot('staging');
  for (const h of ['rules', 'insights', 'work', 'setup']) { await go(h); await shot(h); } if (bad.length) throw new Error(bad.join('\n')); console.log('The window works.');
} catch (e) { await shot('problem').catch(() => {}); throw e; } finally { await Promise.race([app.close(), new Promise(r => setTimeout(r, 5000))]); }
process.exit(0);
