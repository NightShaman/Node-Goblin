import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_JOURNAL_LIMIT, DEFAULT_JOURNAL_TTL_MS, nowMs } from './protocol.mjs';

function clone(value) {
  return structuredClone(value);
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

export class OperationJournal {
  constructor({ ttlMs = DEFAULT_JOURNAL_TTL_MS, limit = DEFAULT_JOURNAL_LIMIT, stateDir = null, filePath, windowsAcceptance = process.platform === 'win32', syncAcceptanceDirectory = syncDirectory } = {}) {
    this.windowsAcceptance = windowsAcceptance;
    this.ttlMs = ttlMs;
    this.limit = limit;
    this.entries = new Map();
    this.accepted = new Map();
    this.filePath = filePath ?? (stateDir ? path.join(stateDir, 'operations.json') : null);
    this.syncAcceptanceDirectory = syncAcceptanceDirectory;
    this.acceptanceParentsSynced = false;
    this.load();
  }

  load(current = nowMs()) {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string') continue;
      if (/^[a-f0-9]{64}$/.test(entry.requestDigest)) this.reserve(entry.id, entry.requestDigest);
      this.entries.set(entry.id, { requestDigest: entry.requestDigest ?? null, result: entry.result, expiresAt: Number(entry.expiresAt) || 0 });
    }
    this.prune(current);
  }

  acceptancePath(id) {
    return path.join(`${this.filePath}.accepted`, crypto.createHash('sha256').update(id).digest('hex'));
  }

  acceptedDigest(id) {
    if (!this.filePath) return this.accepted.get(id) ?? null;
    try { return fs.readFileSync(this.acceptancePath(id), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (this.windowsAcceptance && fs.existsSync(`${this.filePath}.acceptance.sqlite`)) {
      return this.withWindowsAcceptanceStore((db) => db.prepare('SELECT digest FROM acceptance WHERE id = ?').get(id)?.digest ?? null);
    }
    return null;
  }

  withWindowsAcceptanceStore(callback) {
    // SQLite's Windows VFS flushes the rollback journal and database before
    // committing. PERSIST keeps the rollback journal rather than relying on
    // unlinking its directory entry as the commit point.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(`${this.filePath}.acceptance.sqlite`);
    try {
      if (db.prepare('PRAGMA journal_mode = PERSIST').get().journal_mode !== 'persist') {
        throw new Error('Unable to enable persistent rollback journal');
      }
      db.exec('PRAGMA synchronous = FULL; CREATE TABLE IF NOT EXISTS acceptance (id TEXT PRIMARY KEY, digest TEXT NOT NULL)');
      return callback(db);
    } finally { db.close(); }
  }

  reserve(id, digest) {
    if (!this.filePath) {
      if (this.accepted.has(id)) return false;
      this.accepted.set(id, digest);
      return true;
    }
    if (this.windowsAcceptance) {
      if (this.acceptedDigest(id) !== null) return false;
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      return this.withWindowsAcceptanceStore((db) => db.prepare('INSERT OR IGNORE INTO acceptance VALUES (?, ?)').run(id, digest).changes === 1);
    }
    const record = this.acceptancePath(id);
    const directory = path.resolve(path.dirname(record));
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!this.acceptanceParentsSynced) {
      // An existing directory may have been created by an interrupted attempt.
      // Persist the directory chain before accepting a new operation.
      let parent = path.dirname(directory);
      for (;;) {
        this.syncAcceptanceDirectory(parent);
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
      this.acceptanceParentsSynced = true;
    }
    let fd;
    try { fd = fs.openSync(record, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    // Even an incomplete marker must block re-admission. Never remove one on error.
    try { fs.writeFileSync(fd, digest); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    this.syncAcceptanceDirectory(directory);
    return true;
  }

  save() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const payload = JSON.stringify({ entries: [...this.entries.entries()].map(([id, entry]) => ({ id, ...entry })) });
    const tempPath = `${this.filePath}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
    try {
      fs.writeFileSync(tempPath, payload, { mode: 0o600, flag: 'wx' });
      fs.renameSync(tempPath, this.filePath);
    } finally { fs.rmSync(tempPath, { force: true }); }
  }

  prune(current = nowMs(), persist = true) {
    let changed = false;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= current) { this.entries.delete(key); changed = true; }
    }
    while (this.entries.size > this.limit) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
      changed = true;
    }
    if (changed && persist) this.save();
    return changed;
  }

  inspect(id, current = nowMs(), { readOnly = false } = {}) {
    if (!readOnly) this.prune(current);
    const entry = this.entries.get(id);
    if (!entry || entry.expiresAt <= current) return null;
    return { requestDigest: entry.requestDigest, result: clone(entry.result), expiresAt: entry.expiresAt };
  }

  get(id, current = nowMs()) {
    return this.inspect(id, current)?.result ?? null;
  }

  put(id, requestDigest, result, current = nowMs()) {
    this.prune(current, false);
    this.entries.set(id, { requestDigest, result: clone(result), expiresAt: current + this.ttlMs });
    this.prune(current, false);
    this.save();
  }
}
