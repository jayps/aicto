import { DatabaseSync } from 'node:sqlite';

/** One small SQLite file. Everything is a JSON document in a named collection, plus a text index for notes. */
export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS docs(kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id)) WITHOUT ROWID;
      CREATE VIRTUAL TABLE IF NOT EXISTS notes USING fts5(id UNINDEXED, text, topics, tokenize='porter unicode61');`);
    this.q = {
      get: this.db.prepare('SELECT body FROM docs WHERE kind=? AND id=?'),
      all: this.db.prepare('SELECT body FROM docs WHERE kind=?'),
      put: this.db.prepare('INSERT INTO docs(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body'),
      del: this.db.prepare('DELETE FROM docs WHERE kind=? AND id=?'),
    };
  }
  get(kind, id) { if (this.closed) return null; const r = this.q.get.get(kind, String(id)); return r ? JSON.parse(r.body) : null; }
  all(kind) { return this.closed ? [] : this.q.all.all(kind).map(r => JSON.parse(r.body)); }
  put(kind, id, body) { if (this.closed) return body; this.q.put.run(kind, String(id), JSON.stringify(body)); return body; }
  del(kind, id) { if (!this.closed) this.q.del.run(kind, String(id)); }

  addNote(n) {
    if (this.closed) return;
    this.put('note', n.id, n);
    this.db.prepare('DELETE FROM notes WHERE id=?').run(n.id);
    this.db.prepare('INSERT INTO notes(id,text,topics) VALUES(?,?,?)').run(n.id, n.text, (n.topics || []).join(' '));
  }
  findNotes(text, limit = 8) {
    const words = [...new Set(String(text).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [])].slice(0, 40);
    if (!words.length || this.closed) return [];
    return this.db.prepare('SELECT id FROM notes WHERE notes MATCH ? ORDER BY rank LIMIT ?')
      .all(words.map(w => `"${w}"`).join(' OR '), limit).map(r => this.get('note', r.id)).filter(Boolean);
  }
  close() { this.closed = true; this.db.close(); }
}
