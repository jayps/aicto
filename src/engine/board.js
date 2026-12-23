import { run, stripHtml, hash, NeedsJP } from './util.js';

const RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798'; // Azure DevOps, the same for every organisation
const V = 'api-version=7.1';
const FIELDS = ['System.Id', 'System.Rev', 'System.Title', 'System.Description', 'Microsoft.VSTS.Common.AcceptanceCriteria', 'System.Tags', 'System.State', 'System.BoardColumn', 'System.AssignedTo', 'System.WorkItemType', 'System.AreaPath', 'System.ChangedDate', 'System.CreatedBy', 'Microsoft.VSTS.Common.StackRank', 'Microsoft.VSTS.Common.BacklogPriority'];

/** https://dev.azure.com/org/project/_boards/board/t/team/Stories, or the older org.visualstudio.com form */
export function parseBoardUrl(u) {
  let x; try { x = new URL(u.trim()); } catch { throw new NeedsJP('That doesn\'t look like a web address. Open your board in the browser and copy the address from there.'); }
  const p = x.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  let org;
  if (x.hostname === 'dev.azure.com') org = p.shift(); else if (x.hostname.endsWith('.visualstudio.com')) { org = x.hostname.split('.')[0]; if (p[0] === 'DefaultCollection') p.shift(); }
  const project = p.shift(), t = p.indexOf('t');
  if (!org || !project || x.protocol !== 'https:' || p[0] !== '_boards') throw new NeedsJP('That isn\'t a board address. It should start with dev.azure.com and have _boards in it.');
  return { org, project, team: t > 0 ? p[t + 1] : null, level: t > 0 ? p[t + 2] || null : null };
}
export const sameTag = (a, b) => a.toLowerCase().replace(/[\s_-]+/g, '') === b.toLowerCase().replace(/[\s_-]+/g, '');

export class Board {
  /** `pat` is only used when signing in through the Azure command line tool isn't possible. */
  constructor({ org, project, team, level, pat, fetch: f = fetch }) { Object.assign(this, { org, project, team, level, pat, fetch: f }); }

  async auth() {
    if (this.pat) return 'Basic ' + Buffer.from(':' + this.pat).toString('base64');
    if (!this.tok || this.tok.until < Date.now() + 120000) {
      let r;
      try { r = JSON.parse((await run('az', ['account', 'get-access-token', '--resource', RESOURCE, '-o', 'json'], { timeout: 30000 })).stdout); }
      catch (e) { throw new NeedsJP(e.code === 'ENOENT' ? 'The Azure sign-in tool isn\'t on this Mac. Use an access token instead.' : 'Your Azure sign-in has expired. Sign in again, or use an access token.'); }
      this.tok = { v: r.accessToken, until: r.expires_on ? r.expires_on * 1000 : Date.now() + 30 * 60000 };
    }
    return 'Bearer ' + this.tok.v;
  }
  async api(path, { method = 'GET', body, type = 'application/json' } = {}) {
    const url = `https://dev.azure.com/${encodeURIComponent(this.org)}/${path}`;
    const r = await this.fetch(url, { method, headers: { Authorization: await this.auth(), 'Content-Type': type, Accept: 'application/json' }, body: body && JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(30000) });
    if ([203, 301, 302, 401].includes(r.status)) { this.tok = null; throw new NeedsJP('Azure DevOps didn\'t accept your sign-in.'); }
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* handled below */ }
    if (r.status === 403) throw new NeedsJP('Your Azure DevOps account isn\'t allowed to do that.');
    if (!r.ok || !j) throw Object.assign(new Error(j?.message || `Azure DevOps answered ${r.status}`), { status: r.status });
    return j;
  }
  p(rest) { return `${encodeURIComponent(this.project)}/${rest}`; }
  tp(rest) { return `${encodeURIComponent(this.project)}/${this.team ? encodeURIComponent(this.team) + '/' : ''}${rest}`; }

  async connect() {
    const me = (await this.api('_apis/connectionData')).authenticatedUser;
    this.me = { id: me.id, name: me.providerDisplayName || me.customDisplayName || '', mail: me.properties?.Account?.$value || '' };
    const boards = (await this.api(this.tp(`_apis/work/boards?${V}`))).value;
    const b = boards.find(x => x.name.toLowerCase() === (this.level || '').toLowerCase()) || boards.find(x => /stories|requirements|backlog items|issues/i.test(x.name)) || boards[0];
    if (!b) throw new NeedsJP('I can sign in, but I can\'t find a board for this team.');
    const d = await this.api(this.tp(`_apis/work/boards/${b.id}?${V}`));
    this.columnField = d.fields.columnField.referenceName;
    this.columns = d.columns.map(c => ({ name: c.name, type: c.columnType, states: c.stateMappings || {} }));
    return { me: this.me, board: b.name, columns: this.columns.map(c => c.name) };
  }
  url(id) { return `https://dev.azure.com/${encodeURIComponent(this.org)}/${encodeURIComponent(this.project)}/_workitems/edit/${id}`; }

  async ids(where) {
    const q = { query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND ${where}` };
    return (await this.api(this.tp(`_apis/wit/wiql?$top=200&${V}`), { method: 'POST', body: q })).workItems.map(w => w.id);
  }
  async items(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 200) {
      const r = await this.api(this.p(`_apis/wit/workitemsbatch?${V}`), { method: 'POST', body: { ids: ids.slice(i, i + 200), fields: FIELDS, errorPolicy: 'omit' } });
      out.push(...r.value.filter(Boolean).map(w => this.item(w)));
    }
    return out.sort((a, b) => a.order - b.order);
  }
  item({ id, rev, fields: f }) {
    const ask = stripHtml(f['System.Description']), criteria = stripHtml(f['Microsoft.VSTS.Common.AcceptanceCriteria']);
    return {
      id, rev, title: f['System.Title'], ask, criteria, type: f['System.WorkItemType'], state: f['System.State'], column: f['System.BoardColumn'] || '', area: f['System.AreaPath'],
      tags: (f['System.Tags'] || '').split(';').map(s => s.trim()).filter(Boolean), url: this.url(id),
      assignee: f['System.AssignedTo'] ? { id: f['System.AssignedTo'].id, name: f['System.AssignedTo'].displayName } : null, creator: f['System.CreatedBy']?.displayName || '',
      order: f['Microsoft.VSTS.Common.StackRank'] ?? f['Microsoft.VSTS.Common.BacklogPriority'] ?? 1e12, words: hash([f['System.Title'], ask, criteria].join('\n')),
    };
  }
  async inColumns(cols, area) {
    const q = s => `'${String(s).replace(/'/g, "''")}'`;
    const w = `[System.BoardColumn] IN (${cols.map(q).join(', ')})${area ? ` AND [System.AreaPath] UNDER ${q(area)}` : ''} ORDER BY [System.Id]`;
    return this.items(await this.ids(w));
  }
  /** Finished tickets of the last year, to fill Insights. */
  async finished(days = 365) {
    const ids = await this.ids(`[System.AssignedTo] = @me AND [Microsoft.VSTS.Common.ClosedDate] >= @today - ${days | 0} ORDER BY [Microsoft.VSTS.Common.ClosedDate] DESC`);
    if (!ids.length) return [];
    const r = await this.api(this.p(`_apis/wit/workitemsbatch?${V}`), { method: 'POST', body: { ids, fields: ['System.Id', 'System.Title', 'System.Description', 'Microsoft.VSTS.Common.ClosedDate'], errorPolicy: 'omit' } });
    return r.value.filter(Boolean).map(w => ({ id: w.id, title: w.fields['System.Title'], ask: stripHtml(w.fields['System.Description']).slice(0, 600), at: w.fields['Microsoft.VSTS.Common.ClosedDate'] }));
  }

  /** Who put this tag on? Only JP's own tag starts work. */
  async taggedByMe(id, tag) {
    const has = s => (s || '').split(';').some(t => sameTag(t, tag));
    let who = null, skip = 0;
    for (;;) {
      const u = (await this.api(this.p(`_apis/wit/workItems/${id}/updates?$top=200&$skip=${skip}&${V}`))).value;
      for (const x of u) { const c = x.fields?.['System.Tags']; if (c && has(c.newValue) && !has(c.oldValue)) who = x.revisedBy; }
      if (u.length < 200) break; skip += 200;
    }
    return !!who && who.id === this.me.id ? { mine: true } : { mine: false, by: who?.displayName || who?.name || 'someone else' };
  }
  async patch(id, make) {
    for (let i = 0; ; i++) {
      const [it] = await this.items([id]); if (!it) throw new Error('This ticket isn\'t on the board any more.');
      const ops = make(it); if (!ops.length) return it;
      try {
        return this.item(await this.api(this.p(`_apis/wit/workitems/${id}?${V}`), { method: 'PATCH', type: 'application/json-patch+json', body: [{ op: 'test', path: '/rev', value: it.rev }, ...ops] }));
      } catch (e) { if (i < 2 && (e.status === 412 || e.status === 409)) continue; throw e; }
    }
  }
  addTag(id, tag) { return this.patch(id, t => t.tags.some(x => sameTag(x, tag)) ? [] : [{ op: 'add', path: '/fields/System.Tags', value: [...t.tags, tag].join('; ') }]); }
  dropTag(id, tag) { return this.patch(id, t => t.tags.some(x => sameTag(x, tag)) ? [{ op: 'add', path: '/fields/System.Tags', value: t.tags.filter(x => !sameTag(x, tag)).join('; ') }] : []); }
  move(id, column) {
    const c = this.columns.find(x => x.name === column); if (!c) return null;
    return this.patch(id, t => {
      if (t.column === column) return [];
      const s = c.states[t.type], ops = [];
      if (s && s !== t.state) ops.push({ op: 'add', path: '/fields/System.State', value: s });
      if (c.type === 'inProgress') ops.push({ op: 'add', path: `/fields/${this.columnField}`, value: column });
      return ops;
    });
  }
  comment(id, text) {
    const html = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
    return this.api(this.p(`_apis/wit/workItems/${id}/comments?api-version=7.1-preview.4`), { method: 'POST', body: { text: html } });
  }
}
