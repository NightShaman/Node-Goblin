import { MAX_FRAME_BYTES } from './output-frame.mjs';
import { promises as fs } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import crypto from 'node:crypto';

const SUPPORTED = new Set(['files_read', 'files_list', 'files_find', 'files_inspect', 'files_search', 'files_write', 'files_edit']);
const fingerprint = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

// One daemon-local owner per canonical path, shared by write and edit.
const mutations = new Map();
async function mutationPath(filePath) {
  try { return await fs.realpath(filePath); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(filePath);
    return parent === filePath ? filePath : path.join(await mutationPath(parent), path.basename(filePath));
  }
}
async function snapshot(filePath) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('atomic_mutation_requires_single_link_file');
    return { stat, content: await fs.readFile(filePath) };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const contentVersion = (content) => crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
async function mutate(filePath, a, edit, signal) {
  const target = await mutationPath(filePath);
  const lockKey = process.platform === 'win32' ? target.toLowerCase() : target;
  const previous = mutations.get(lockKey) || Promise.resolve();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  mutations.set(lockKey, held);
  await previous;
  let temporary;
  try {
    signal?.throwIfAborted();
    const before = await snapshot(target);
    if (a.expectedContentHash !== undefined && a.expectedContentHash !== (before ? contentVersion(before.content) : null)) throw new Error('content_version_conflict');
    let content = String(a.content ?? '');
    if (edit) {
      if (!before) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      const text = before.content.toString('utf8');
      const oldText = String(a.oldText ?? '');
      const count = oldText ? text.split(oldText).length - 1 : 0;
      if (count !== 1) throw new Error(count ? 'old_text_not_unique' : 'old_text_not_found');
      content = text.replace(oldText, String(a.newText ?? ''));
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    temporary = path.join(path.dirname(target), `.node-goblin-${crypto.randomUUID()}.tmp`);
    await fs.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: before ? before.stat.mode & 0o777 : 0o666 });
    if (before && process.platform !== 'win32') {
      const staged = await fs.stat(temporary);
      if (staged.uid !== before.stat.uid || staged.gid !== before.stat.gid) await fs.chown(temporary, before.stat.uid, before.stat.gid);
      await fs.chmod(temporary, before.stat.mode & 0o7777);
    }
    const current = await snapshot(target);
    // Detect outside writers since our read. POSIX rename has no compare-and-swap:
    // independent editors must cooperate to exclude the final check/rename race.
    if (Boolean(before) !== Boolean(current) || (before && (before.stat.ino !== current.stat.ino || before.stat.dev !== current.stat.dev
      || before.stat.mtimeMs !== current.stat.mtimeMs || before.stat.ctimeMs !== current.stat.ctimeMs || !before.content.equals(current.content)))) throw new Error('content_version_conflict');
    signal?.throwIfAborted();
    await fs.rename(temporary, target);
    temporary = null;
    return { existed: Boolean(before), bytesWritten: Buffer.byteLength(content), contentHash: contentVersion(Buffer.from(content)) };
  } finally {
    if (temporary) await fs.unlink(temporary).catch(() => {});
    release();
    if (mutations.get(lockKey) === held) mutations.delete(lockKey);
  }
}

// Defaults bound recursive work and response volume; explicit positive caller
// limits override them. Null/omitted values select defaults, never one entry.
const bound = (value, fallback) => value == null || value === '' || !Number.isSafeInteger(Number(value)) || Number(value) < 1 ? fallback : Number(value);
const traversalBudget = () => bound(process.env.BURROW_FILESYSTEM_TRAVERSAL_ENTRIES, 4000);
const globRegex = (pattern) => {
  let source = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        // A globstar followed by slash also matches no directory components.
        if (pattern[i + 1] === '/') { i += 1; source += '(?:.*/)?'; }
        else source += '.*';
      } else source += '[^/]*';
    } else if (c === '?') source += '[^/]';
    else source += /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`${source}$`);
};

async function walk(root, { maxDepth, maxEntries, signal }) {
  const entries = [];
  const warnings = [];
  let depthTruncated = false;
  let entryBudgetExhausted = false;
  async function visit(dir, depth) {
    signal?.throwIfAborted();
    let children;
    try { children = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (error) { if (dir === root) throw error; warnings.push(`unreadable_directory:${path.relative(root, dir)}:${error.code || 'error'}`); return; }
    for (const item of children) {
      if (item.name.startsWith('.') || item.name === 'node_modules') continue;
      if (entries.length >= maxEntries) { entryBudgetExhausted = true; return; }
      const absolute = path.join(dir, item.name);
      const isDirectory = item.isDirectory();
      entries.push({ path: path.relative(root, absolute), type: isDirectory ? 'directory' : item.isFile() ? 'file' : item.isSymbolicLink() ? 'symlink' : 'other' });
      if (isDirectory) {
        if (depth < maxDepth) await visit(absolute, depth + 1);
        else {
          try { const hidden = await fs.readdir(absolute); if (hidden.some(name => !name.startsWith('.') && name !== 'node_modules')) depthTruncated = true; }
          catch (error) { warnings.push(`unreadable_directory:${path.relative(root, absolute)}:${error.code || 'error'}`); }
        }
      }
      if (entryBudgetExhausted) return;
    }
  }
  await visit(root, 0);
  return { entries, depthTruncated, entryBudgetExhausted, warnings };
}

const traversalMeta = (listing, extra = {}) => {
  const depthTruncated = listing?.depthTruncated === true;
  const entryBudgetExhausted = listing?.entryBudgetExhausted === true;
  const truncated = extra.frameLimitReached || depthTruncated || entryBudgetExhausted || extra.resultLimitReached === true;
  const warnings = [...(listing?.warnings || [])];
  if (extra.frameLimitReached) warnings.push('transport frame limit reached; some matches were not returned');
  if (depthTruncated) warnings.push('depth limit reached; some directories were not traversed');
  if (entryBudgetExhausted) warnings.push('entry budget reached; some entries were not returned');
  if (extra.resultLimitReached) warnings.push('result limit reached; some matches were not returned');
  return { truncated, depthTruncated, entryBudgetExhausted, incomplete: truncated || warnings.length > 0, warnings };
};

async function readRange(filePath, args, signal) {
  const offsetBytes = Number(args.offsetBytes ?? 0);
  const budget = Number(args.maxBytes ?? 512000);
  const encoding = args.encoding || 'utf8';
  if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0 || !Number.isSafeInteger(budget) || budget < 1) throw new Error('invalid_read_range');
  const file = await fs.open(filePath, 'r');
  try {
    const stat = await file.stat();
    if (stat.isDirectory()) throw new Error('EISDIR');
    if (!stat.isFile()) throw new Error('not_regular_file');
    const length = Math.min(budget, MAX_FRAME_BYTES, Math.max(0, stat.size - offsetBytes));
    const data = Buffer.allocUnsafe(length);
    let n = 0;
    while (n < length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(data, n, length - n, offsetBytes + n);
      if (!bytesRead) throw new Error('file_changed_during_read');
      n += bytesRead;
    }
    signal?.throwIfAborted();
    let content;
    if (/^utf-?8$/i.test(encoding)) {
      if ((data[0] & 0xc0) === 0x80) throw new Error('utf8_offset_inside_scalar');
      // Stream mode withholds a split final scalar. At EOF a partial scalar is malformed.
      try {
        content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data, { stream: offsetBytes + n < stat.size });
      } catch { throw new Error('invalid_utf8'); }
      if (n && !content) throw new Error('utf8_budget_too_small');
      n = Buffer.byteLength(content);
    } else content = data.toString(encoding);
    const truncated = offsetBytes + n < stat.size;
    return { encoding, bytes: stat.size, modifiedAt: stat.mtime.toISOString(), offsetBytes, returnedBytes: n,
      contentHash: contentVersion(data.subarray(0, n)), truncated, nextOffsetBytes: truncated ? offsetBytes + n : null, content };
  } finally { await file.close(); }
}

const PREVIEW = 1000;
function preview(text, hit, width) {
  let start = Math.max(0, Math.min(text.length - PREVIEW, hit + Math.floor((width - PREVIEW) / 2)));
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  let end = Math.min(text.length, start + PREVIEW);
  if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(start, end);
}

// One hit per logical line. Retain only overlap and preview context, even for
// newline-free files. Hold a trailing CR until the following chunk or EOF.
async function* searchLines(handle, query, signal, resume) {
  let offset = resume?.offset ?? 0, line = resume?.line ?? 1;
  let tail = '', emitted = false, consumed = offset;
  const decoder = new StringDecoder('utf8');
  const stream = handle.createReadStream({ start: offset, autoClose: false, signal });
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const complete = newline !== -1;
      const end = complete ? newline : chunk.length;
      const part = decoder.write(chunk.subarray(start, end)) + (complete ? decoder.end() : '');
      consumed += end - start + Number(complete);
      start = end + 1;
      if (!emitted) {
        tail += part;
        const text = tail.endsWith('\r') ? tail.slice(0, -1) : tail;
        const hit = text.indexOf(query);
        if (hit >= 0 && (complete || text.length - hit >= query.length + PREVIEW)) {
          yield { offset, line, text: preview(text, hit, query.length) };
          emitted = true;
        } else if (hit < 0) tail = tail.slice(-(query.length + PREVIEW));
      }
      if (complete) { offset = consumed; line++; emitted = false; tail = ''; }
    }
  }
  tail += decoder.end();
  const hit = tail.indexOf(query);
  if (!emitted && hit >= 0) yield { offset, line, text: preview(tail, hit, query.length) };
}

// A position points at the first *unreturned* item. Only indices, an optional
// raw line boundary and a revision digest cross the wire. No client paths or
// persistent handles. Restart invalidates positions instead of restarting work.
const cursorKey = crypto.randomBytes(32);
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const sign = (scope, body) => crypto.createHmac('sha256', cursorKey).update(scope + '.' + body).digest('base64url');
function unpack(scope, cursor) {
  if (cursor == null) return null;
  if (typeof cursor !== 'string' || cursor.length > MAX_FRAME_BYTES) throw new Error('traversal_cursor_invalid');
  const [body, mac, ...extra] = cursor.split('.');
  if (extra.length || !body || sign(scope, body) !== mac) throw new Error('traversal_cursor_invalid');
  return JSON.parse(Buffer.from(body, 'base64url'));
}
const stale = () => new Error('traversal_cursor_stale');
async function revision(file, follow = false) {
  const s = typeof file === 'string' ? await (follow ? fs.stat : fs.lstat)(file, { bigint: true }) : await file.stat({ bigint: true });
  if (typeof file === 'string' && !follow && s.isSymbolicLink()) throw stale();
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.mode].join(':');
}

async function traversal(params, a, { signal, transport, requestId, operationId }) {
  const { tool } = params;
  const root = path.resolve(String(a.dirPath));
  const find = tool === 'files_find';
  const query = String(a.query || '');
  if (!find && !query) throw new Error('query_required');
  const pattern = String(a.pattern || '*');
  const matcher = find && globRegex(pattern);
  const depth = bound(a.maxDepth, 8);
  const visits = bound(a.maxTraversalEntries, traversalBudget());
  const requested = find ? bound(a.maxEntries, 500) : bound(a.maxMatches, 200);
  const limit = Math.min(requested, bound(a.receiptPageSize, requested));
  const scope = digest([transport, params.parentRunId, a.traversalScope, a.workspaceRoot, root, tool, find ? pattern : query, depth]);
  let pending = unpack(scope, a.cursor);
  const rows = [], meta = { warnings: [] }, flags = {};
  const result = { tool, ok: true, dirPath: root, ...(find ? { pattern, paths: rows } : { query, matches: rows }), error: null, artifacts: null };
  // Reserve both envelope IDs, result metadata, warning flags and cursor.
  const capacity = MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify([requestId,operationId,result])) - 2048;
  let bytes = 0, visited = 0, nextCursor = null;
  function pause(position) {
    const body = Buffer.from(JSON.stringify(position)).toString('base64url');
    nextCursor = `${body}.${sign(scope, body)}`;
    if (bytes + nextCursor.length > capacity) throw new Error('output_frame_too_large');
  }
  function collect(row, position) {
    const cost = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (rows.length >= limit) flags.resultLimitReached = true;
    else if (bytes + cost > capacity - 512) flags.frameLimitReached = true;
    else { rows.push(row); bytes += cost; return; }
    if (!rows.length) throw new Error('output_frame_too_large');
    pause(position);
  }
  function warn(message) {
    const cost = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (bytes + cost > capacity - 512) { meta.warningsOmitted = true; return; }
    meta.warnings.push(message); bytes += cost;
  }
  async function visit(dir, indices, parentStamp) {
    signal?.throwIfAborted();
    const level = indices.length;
    let children, stamp;
    try {
      stamp = await revision(dir, !level);
      children = (await fs.readdir(dir, { withFileTypes:true }))
        .filter(e => !e.name.startsWith('.') && e.name !== 'node_modules')
        .sort((a,b) => a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (error) {
      if (pending || error.message === 'traversal_cursor_stale') throw stale();
      if (!level) throw error;
      warn(`unreadable_directory:${path.relative(root, dir)}:${error.code || 'error'}`); return;
    }
    const chain = digest([parentStamp, stamp]);
    const start = pending?.indices[level] ?? 0;
    if (pending && start >= children.length) throw stale();
    for (let i = start; i < children.length && !nextCursor; i++) {
      signal?.throwIfAborted();
      const item = children[i], file = path.join(dir,item.name), relative = path.relative(root,file);
      const index = [...indices,i];
      const branch = digest([chain,item.name]);
      const descend = item.isDirectory() && level < depth;
      if (pending && pending.indices.length > index.length) {
        if (!descend) throw stale();
        await visit(file,index,branch);
        continue;
      }
      const resume = pending;
      const position = { indices:index, stamp:branch };
      if (resume && resume.stamp !== branch) throw stale();
      pending = null;
      if (visited >= visits) { meta.entryBudgetExhausted = true; pause(position); break; }
      visited++;
      if (find && matcher.test(relative.split(path.sep).join('/'))) collect(relative,position);
      if (nextCursor) break;
      if (descend) await visit(file,index,branch);
      else if (item.isDirectory()) {
        try { if ((await fs.readdir(file)).some(n => !n.startsWith('.') && n !== 'node_modules')) meta.depthTruncated = true; }
        catch (error) { warn(`unreadable_directory:${relative}:${error.code || 'error'}`); }
      } else if (!find && item.isFile()) {
        let handle;
        try {
          const version = await revision(file);
          if (resume?.version && resume.version !== version) throw stale();
          handle = await fs.open(file,'r');
          if (await revision(handle) !== version) throw stale();
          for await (const hit of searchLines(handle, query, signal, resume)) {
            collect({ filePath:relative, line:hit.line, text:hit.text }, { ...position, version, offset:hit.offset, line:hit.line });
            if (nextCursor) break;
          }
          if (await revision(file) !== version) throw stale();
        } catch (error) {
          signal?.throwIfAborted();
          if (error.message === 'output_frame_too_large') throw error;
          if (resume?.version || error.message === 'traversal_cursor_stale') throw stale();
          warn(`unreadable_file:${relative}:${error.code || 'error'}`);
        } finally { await handle?.close(); }
      }
    }
    if (await revision(dir, !level) !== stamp) throw stale();
    signal?.throwIfAborted();
  }
  await visit(root, [], null);
  if (meta.warningsOmitted) meta.warnings.push('additional warnings omitted at frame limit');
  return { ...result, ...traversalMeta(meta, flags), nextCursor, hasMore: !!nextCursor };
}

export async function runFilesystem(params = {}, { signal, transport, requestId, operationId, now = () => Date.now() } = {}) {
  const started = now();
  const tool = String(params.tool || '');
  const a = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
  let result;
  try {
    if (!SUPPORTED.has(tool)) throw Object.assign(new Error('native_filesystem_tool_unsupported'), { code: 'native_filesystem_tool_unsupported' });
    signal?.throwIfAborted();
    if (tool === 'files_read') {
      const filePath = path.resolve(String(a.filePath));
      result = { tool, ok: true, filePath, workspaceRoot: a.workspaceRoot || null,
        ...await readRange(filePath, a, signal), error: null, warnings: [], artifacts: null };
    } else if (tool === 'files_inspect') {
      const target = path.resolve(String(a.path)); try { const stat = await fs.lstat(target); result = { tool, ok: true, path: target, exists: true, type: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'symlink' : 'other', size: stat.size, modifiedAt: stat.mtime.toISOString(), symlinkTarget: stat.isSymbolicLink() ? await fs.readlink(target) : null, error: null, artifacts: null }; } catch (error) { if (error.code !== 'ENOENT') throw error; result = { tool, ok: true, path: target, exists: false, type: null, size: null, modifiedAt: null, symlinkTarget: null, error: null, artifacts: null }; }
    } else if (tool === 'files_list') {
      const root = path.resolve(String(a.dirPath));
      const listing = await walk(root, { maxDepth: bound(a.maxDepth, 4), maxEntries: bound(a.maxEntries, 500), signal });
      result = { tool, ok: true, dirPath: root, entries: listing.entries, ...traversalMeta(listing), error: null, artifacts: null };
    } else if (tool === 'files_find' || tool === 'files_search') {
      result = await traversal(params, a, { signal, transport, requestId, operationId });
    } else if (tool === 'files_write') {
      const filePath = path.resolve(String(a.filePath));
      const changed = await mutate(filePath, a, false, signal);
      result = { tool, ok: true, filePath, workspaceRoot: a.workspaceRoot || null, encoding: 'utf8', created: !changed.existed, overwrote: changed.existed, bytesWritten: changed.bytesWritten, contentHash: changed.contentHash, error: null, artifacts: null };
    } else {
      const filePath = path.resolve(String(a.filePath));
      const changed = await mutate(filePath, a, true, signal);
      result = { tool, ok: true, filePath, replaced: 1, changedFiles: [filePath], contentHash: changed.contentHash, error: null, artifacts: null };
    }
  } catch (error) {
    const code = String(error?.code || error?.message || 'native_filesystem_failed').split(':')[0];
    const base = { tool: tool || 'native_filesystem', ok: false, error: code, diagnostic: { code, message: code }, warnings: [], artifacts: null };
    if (tool === 'files_read' || tool === 'files_write' || tool === 'files_edit') result = { ...base, filePath: typeof a.filePath === 'string' ? a.filePath : null };
    else if (tool === 'files_inspect') result = { ...base, path: typeof a.path === 'string' ? a.path : null };
    else result = { ...base, dirPath: typeof a.dirPath === 'string' ? a.dirPath : null };
  }
  result.resultFingerprint = fingerprint(result); result.durationMs = now() - started; result.execution = { kind: 'gateway', protocolMethod: 'filesystem.execute' }; return result;
}
