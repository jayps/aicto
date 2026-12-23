import electron from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Engine, safeLink } from './engine/engine.js';
import { Browser } from './engine/browser.js';
import { fixPath, NeedsJP } from './engine/util.js';

const { app, BrowserWindow, Menu, Notification, Tray, clipboard, dialog, ipcMain, nativeImage, net, powerMonitor, powerSaveBlocker, protocol, safeStorage, shell } = electron;
const here = path.dirname(fileURLToPath(import.meta.url)), sample = process.argv.includes('--sample');
let win, tray, engine, quitting = false, awake = null, working = false;

app.setName('AI CTO');
if (sample) app.setPath('userData', path.join(app.getPath('temp'), 'aicto-sample'));
if (!app.requestSingleInstanceLock()) app.quit();
protocol.registerSchemesAsPrivileged([{ scheme: 'desk', privileges: { standard: true, secure: true } }]);

/** Access tokens, only if JP types one in. Encrypted with a key that macOS keeps in the Keychain. */
class Keys {
  constructor(f) { this.f = f; try { this.v = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { this.v = {}; } }
  get(k) { try { return this.v[k] ? safeStorage.decryptString(Buffer.from(this.v[k], 'base64')) : undefined; } catch { return undefined; } }
  set(k, s) { if (!s) delete this.v[k]; else { if (!safeStorage.isEncryptionAvailable()) throw new NeedsJP('This Mac can\'t store the token safely right now.'); this.v[k] = safeStorage.encryptString(s).toString('base64'); } fs.writeFileSync(this.f, JSON.stringify(this.v), { mode: 0o600 }); }
}

function show(go) {
  if (!win) {
    win = new BrowserWindow({ width: 1240, height: 860, minWidth: 720, minHeight: 560, show: false, title: 'AI CTO', titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 20, y: 20 }, backgroundColor: '#ffffff', webPreferences: { preload: path.join(here, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
    win.loadURL('desk://app/index.html'); win.once('ready-to-show', () => win.show());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); win.webContents.on('will-navigate', (e, u) => { if (!u.startsWith('desk://app/')) e.preventDefault(); });
    win.on('close', e => { if (!quitting && process.platform === 'darwin') { e.preventDefault(); win.hide(); } }); win.on('closed', () => { win = null; });
  } else { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  if (go) win.webContents.isLoading() ? win.webContents.once('did-finish-load', () => win.webContents.send('go', go)) : win.webContents.send('go', go);
}
const send = s => { if (win && !win.isDestroyed()) win.webContents.send('state', s); const n = s.tickets.filter(t => ['answer', 'review'].includes(t.lane)).length + s.items.length; app.dock?.setBadge(n ? String(n) : ''); tray?.setTitle(n ? ` ${n}` : ''); };
const keepAwake = () => { // only while agents work and the charger is in
  const want = working && engine.settings.awake && !powerMonitor.isOnBatteryPower();
  if (want && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension'); else if (!want && awake !== null) { powerSaveBlocker.stop(awake); awake = null; }
};
const inside = (dir, p) => p.startsWith(dir + path.sep);

app.on('second-instance', () => show()); app.on('activate', () => show()); app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', async e => { if (quitting) return; e.preventDefault(); quitting = true; try { await Promise.race([engine?.close(), new Promise(r => setTimeout(r, 8000))]); } finally { app.quit(); } });

app.whenReady().then(async () => {
  await fixPath();
  const dir = app.getPath('userData'); fs.mkdirSync(dir, { recursive: true });
  const demos = path.join(dir, 'demos'), ui = path.join(here, 'ui');
  protocol.handle('desk', r => {
    const u = new URL(r.url), base = u.host === 'app' ? ui : u.host === 'demo' ? demos : null, f = base && path.normalize(path.join(base, decodeURIComponent(u.pathname)));
    return f && inside(base, f) && fs.existsSync(f) ? net.fetch(pathToFileURL(f).href) : new Response('', { status: 404 });
  });
  const browser = new Browser(electron, { allow: () => String(engine.settings.rules.sites || '').split(/[\s,]+/).filter(x => /^[\w.-]+\.[a-z]{2,}$/i.test(x)) });
  const notify = (title, body, id) => { if (!Notification.isSupported()) return; const n = new Notification({ title, body }); n.on('click', () => show(id ? 't-' + id : 'home')); n.show(); };
  const extra = sample ? await (await import('../test/fake/sample.js')).sample(dir) : { sdk: await import('@anthropic-ai/claude-agent-sdk') };
  engine = new Engine({ dir, browser, secrets: new Keys(path.join(dir, 'keys.json')), notify, ...extra });
  engine.on('change', send); engine.on('working', w => { working = w; keepAwake(); });
  engine.on('settings', s => { keepAwake(); if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: s.login }); });
  for (const e of ['on-ac', 'on-battery']) powerMonitor.on(e, keepAwake); powerMonitor.on('resume', () => setTimeout(() => engine.tick(), 5000));

  const calm = f => async (e, ...a) => { if (e.senderFrame?.url && !e.senderFrame.url.startsWith('desk://app/')) return { error: 'Not allowed.' }; try { return { value: await f(...a) }; } catch (x) { if (!(x instanceof NeedsJP)) console.error(x); return { error: x instanceof NeedsJP ? x.message : 'That didn\'t work. ' + String(x.message || '').split('\n')[0].slice(0, 200) }; } };
  ipcMain.handle('state', calm(() => engine.snapshot())); ipcMain.handle('act', calm((n, a) => engine.act(n, a)));
  ipcMain.handle('copy', calm(t => { clipboard.writeText(t); }));
  ipcMain.handle('pickFolder', calm(async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath: path.join(app.getPath('home'), 'projects') }); return r.canceled ? null : r.filePaths[0]; }));
  ipcMain.handle('open', calm(u => { const x = new URL(u); if (x.protocol !== 'https:' || !(['github.com', 'dev.azure.com', 'claude.ai'].includes(x.hostname) || safeLink(u))) throw new NeedsJP('I don\'t open that address.'); return shell.openExternal(x.href); }));

  Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }, ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' }])] }, { role: 'windowMenu' }]));
  if (process.platform === 'darwin') {
    const i = nativeImage.createFromPath(path.join(here, '../assets/trayTemplate.png')); i.setTemplateImage(true); tray = new Tray(i); tray.setToolTip('AI CTO');
    const menu = () => tray.popUpContextMenu(Menu.buildFromTemplate([{ label: 'Open AI CTO', click: () => show() }, { label: engine.flags.paused ? 'Resume all agents' : 'Pause all agents', click: () => engine.act('pause', { on: !engine.flags.paused }) }, { type: 'separator' }, { label: 'Quit', click: () => app.quit() }]));
    tray.on('click', () => show()); tray.on('right-click', menu);
  }
  if (!app.getLoginItemSettings().wasOpenedAtLogin) show();
  engine.start();
  if (sample) globalThis.__engine = engine;
});
