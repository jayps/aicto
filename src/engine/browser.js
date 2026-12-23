import path from 'node:path';
import fs from 'node:fs';
import { sleep, clip } from './util.js';

/* A hidden browser window, used by agents to try the change and to record the demo JP watches.
   It can only open this Mac's own test copy of the project. */

const FIND = `(t => {
  const vis = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  try { const e = [...document.querySelectorAll(t)].find(vis); if (e) return e; } catch {}
  const n = s => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase(), w = n(t);
  for (const l of document.querySelectorAll('label')) if (n(l.textContent).includes(w)) { const e = l.control || l.querySelector('input,select,textarea'); if (e) return e; }
  const all = [...document.querySelectorAll('a,button,input,select,textarea,summary,option,[role],[tabindex],[onclick],td,th,li,h1,h2,h3,p,span,div')].filter(vis);
  const names = e => [e.innerText, e.value, e.placeholder, e.title, e.getAttribute('aria-label')].map(n);
  const pick = f => all.filter(f).sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0];
  return pick(e => names(e).includes(w)) || pick(e => names(e).some(x => x && x.includes(w)));
})`;

export class Browser {
  constructor(electron, { allow = () => [], width = 1280, height = 720 } = {}) { Object.assign(this, { electron, allow, width, height }); }

  ok(u) {
    try { const x = new URL(u); if (['data:', 'blob:', 'about:', 'devtools:'].includes(x.protocol)) return true;
      if (!['http:', 'https:', 'ws:', 'wss:'].includes(x.protocol)) return false;
      return ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname) || this.allow().some(a => x.hostname === a || x.hostname.endsWith('.' + a)); } catch { return false; }
  }
  async open(key) {
    const { BrowserWindow, session } = this.electron, part = 'ticket-' + key, ses = session.fromPartition(part); // kept in memory only
    ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !this.ok(d.url) }));
    ses.setPermissionRequestHandler((_, __, cb) => cb(false)); ses.on('will-download', (e, item) => { this.download = item.getFilename(); e.preventDefault(); });
    const w = new BrowserWindow({ show: false, width: this.width, height: this.height, useContentSize: true, webPreferences: { partition: part, offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    w.webContents.setWindowOpenHandler(({ url }) => { if (this.ok(url)) w.loadURL(url).catch(() => {}); return { action: 'deny' }; });
    w.webContents.setAudioMuted(true); w.webContents.setFrameRate(10);
    this.errs = []; this.painted = null; w.webContents.on('paint', (_, __, image) => { this.painted = image; });
    w.webContents.on('console-message', e => { if (e.level === 'error') this.errs.push(clip(e.message, 300)); });
    return w;
  }
  js(w, code) { return w.webContents.executeJavaScript(code, true); }
  async calm(w) { // wait until the page has stopped changing for a moment
    let last = '';
    for (let i = 0; i < 24; i++) { await sleep(250); const s = await this.js(w, 'document.readyState + document.body?.innerText.length + document.images.length + location.href').catch(() => ''); if (s === last && s.startsWith('complete')) return; last = s; }
  }
  async step(w, s) {
    const wc = w.webContents, t = JSON.stringify(s.target || '');
    if (s.do === 'open') {
      if (!this.ok(s.target)) throw new Error('This browser only opens the test copy on this Mac.');
      await w.loadURL(s.target).catch(e => { if (!/ERR_ABORTED/.test(e.message)) throw new Error('The page didn\'t open: ' + e.message); });
    } else if (s.do === 'wait') { if (s.target) { for (let i = 0; i < 60; i++) { if (await this.js(w, `!!${FIND}(${t})`)) return; await sleep(250); } throw new Error(`"${s.target}" never appeared.`); } await sleep(Math.min(+s.text || 1000, 10000)); }
    else if (s.do === 'press') { for (const type of ['keyDown', 'char', 'keyUp']) if (type !== 'char' || s.text.length === 1 || s.text === 'Enter') wc.sendInputEvent({ type, keyCode: s.text === 'Enter' && type === 'char' ? '\r' : s.text }); }
    else if (s.do === 'scroll') await this.js(w, s.target ? `${FIND}(${t})?.scrollIntoView({block:'center'})` : 'scrollBy(0, innerHeight * .8)');
    else if (s.do === 'choose') { if (this.rec) { const r = await this.js(w, `(() => { const e = ${FIND}(${t}); if (!e) return null; e.scrollIntoView({block: 'center'}); const b = e.getBoundingClientRect(); return {l: b.x, t: b.y, w: b.width, h: b.height}; })()`); if (r) { await this.mark(w, r); await sleep(250); await this.snap(w); await this.js(w, 'document.getElementById("__aicto")?.remove()'); } } const ok = await this.js(w, `(() => { const e = ${FIND}(${t}); const o = e && [...(e.options || [])].find(o => o.text.trim() === ${JSON.stringify(s.text)} || o.value === ${JSON.stringify(s.text)}); if (!o) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, o.value); e.dispatchEvent(new Event('input', {bubbles: true})); e.dispatchEvent(new Event('change', {bubbles: true})); return true; })()`); if (!ok) throw new Error(`Couldn't choose "${s.text}" in "${s.target}".`); }
    else if (s.do === 'click' || s.do === 'type') {
      const r = await this.js(w, `(() => { const e = ${FIND}(${t}); if (!e) return null; e.scrollIntoView({block: 'center', inline: 'center'}); const b = e.getBoundingClientRect(); return {x: b.x + b.width / 2, y: b.y + b.height / 2, l: b.x, t: b.y, w: b.width, h: b.height}; })()`);
      if (!r) throw new Error(`Couldn't find "${s.target}" on the page.`);
      if (this.rec) { await this.mark(w, r); await this.snap(w); await sleep(450); await this.snap(w); }
      const p = { x: Math.round(r.x), y: Math.round(r.y) };
      wc.sendInputEvent({ type: 'mouseMove', ...p }); wc.sendInputEvent({ type: 'mouseDown', ...p, button: 'left', clickCount: 1 }); wc.sendInputEvent({ type: 'mouseUp', ...p, button: 'left', clickCount: 1 });
      if (this.rec) await this.js(w, 'document.getElementById("__aicto")?.remove()');
      if (s.do === 'type') { await sleep(80); await this.js(w, 'document.activeElement?.select?.()'); if (s.text) await wc.insertText(s.text); else wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' }); }
    } else throw new Error('Unknown step.');
  }
  mark(w, r) { return this.js(w, `(() => { document.getElementById('__aicto')?.remove(); const d = document.createElement('div'); d.id = '__aicto'; d.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:3px solid #4f8fd0;border-radius:8px;box-shadow:0 0 0 6px #4f8fd044;left:${r.l - 4}px;top:${r.t - 4}px;width:${r.w + 8}px;height:${r.h + 8}px;box-sizing:border-box'; document.documentElement.append(d); })()`); }
  async image(w) { // the last painted picture is the fallback, because a capture can fail while a page is changing
    for (let i = 0; i < 3; i++) { const x = await w.webContents.capturePage().catch(() => null); if (x && !x.isEmpty()) return x; await sleep(120); }
    return this.painted && !this.painted.isEmpty() ? this.painted : null;
  }
  async snap(w) {
    const i = await this.image(w); if (!i) return; const b = i.resize({ width: 1280 }).toJPEG(72);
    if (this.prev?.equals(b)) return; this.prev = b;
    const f = `s${String(this.rec.n).padStart(2, '0')}-${String(this.rec.frames.length).padStart(2, '0')}.jpg`;
    fs.writeFileSync(path.join(this.rec.dir, f), b); this.rec.frames.push(f);
  }
  /** Do the steps. With `dir`, also record them. Returns what the page looks like at the end. */
  async go(key, steps, { dir, signal } = {}) {
    while (this.busy) await sleep(300, signal); this.busy = true; this.download = null;
    let w; const out = [];
    try {
      w = await this.open(key);
      if (dir) { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); }
      for (const [n, s] of steps.entries()) {
        if (signal?.aborted) throw new Error('stopped');
        this.rec = dir ? { dir, n, frames: [] } : null;
        try { await this.step(w, s); } catch (e) { return { ok: false, error: `Step ${n + 1} (${s.do} ${s.target || s.text || ''}): ${e.message}`, ...await this.look(w) }; }
        if (this.rec) for (let i = 0; i < 5; i++) { await sleep(180); await this.snap(w); }
        await this.calm(w);
        if (this.rec) { await this.snap(w); if (!this.rec.frames.length) { this.prev = null; await this.snap(w); } out.push({ caption: s.caption || '', frames: this.rec.frames }); }
      }
      return { ok: true, steps: out, download: this.download, ...await this.look(w) };
    } finally { this.rec = null; this.prev = null; this.busy = false; w?.destroy(); }
  }
  async look(w) {
    const text = clip(await this.js(w, 'location.href + "\\n" + document.title + "\\n\\n" + document.body.innerText').catch(() => ''), 6000), i = await this.image(w).catch(() => null);
    return { text, errors: this.errs.slice(-8), image: i ? i.resize({ width: 1024 }).toJPEG(70).toString('base64') : null };
  }
}
