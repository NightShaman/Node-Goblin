import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { truncateUtf8 } from './protocol.mjs';

export const OUTPUT_LIMIT = 8 * 1024 * 1024;
const BLOCK = 65536, PAGE = 16384, TTL = 3600000;
const streams = ['stdout', 'stderr'];
const unavailable = (reason = 'not_found') => ({ status: 'unavailable', reason });
const nameFor = (gatewayId, operationId, scope) => crypto.createHash('sha256')
  .update(JSON.stringify([gatewayId, operationId, scope])).digest('hex');

// One writer per state directory. A block is durable before the authenticated
// manifest can reference it. After a crash only published prefixes are served.
export class ProcessOutput {
  constructor(stateDir, now = Date.now, quota = 128 * 1024 * 1024) {
    this.root = path.join(stateDir, 'process-output-v1');
    this.now = now;
    this.quota = quota;
    try {
      fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(this.root).isDirectory()) throw new Error('output_directory_invalid');
      const key = path.join(this.root, 'key');
      if (!fs.existsSync(key)) fs.writeFileSync(key, crypto.randomBytes(32), { mode: 0o600, flag: 'wx', flush: true });
      this.key = fs.readFileSync(key);
      this.sweep();
      this.timer = setInterval(() => { try { this.sweep(); } catch {} }, 60000).unref();
    } catch { this.key = null; }
  }

  sweep() {
    let count = 0, used = 0;
    for (const name of fs.readdirSync(this.root)) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const dir = path.join(this.root, name);
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory()) continue;
      const age = this.now() - stat.birthtimeMs;
      let expired = age > TTL, forget = age > TTL * 2;
      try {
        const { expiresAt } = this.meta(name);
        expired = this.now() >= expiresAt;
        forget = this.now() >= expiresAt + TTL;
      } catch {}
      if (expired) {
        for (const file of fs.readdirSync(dir)) {
          if (/^(?:stdout|stderr)-[0-9]+(?:\.tmp)?$/.test(file) || file === 'meta.tmp' || (forget && file === 'meta')) fs.rmSync(path.join(dir, file));
        }
        if (forget && !fs.readdirSync(dir).length) { fs.rmdirSync(dir); continue; }
      }
      for (const file of fs.readdirSync(dir)) {
        if (file !== 'meta') used += fs.statSync(path.join(dir, file)).size;
      }
      count++;
    }
    this.used = used;
    this.count = count;
  }

  // The authenticated controller re-derives the opaque operation scope on
  // every read. The gateway's on-disk key alone cannot decrypt output blocks.
  blockKey(scope) { return crypto.createHmac('sha256', this.key).update(scope).digest(); }

  write(name, file, bytes, key = this.key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`${name}/${file}`));
    const body = Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    const dest = path.join(this.root, name, file);
    fs.writeFileSync(dest + '.tmp', body, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(dest + '.tmp', dest);
  }

  load(name, file, key = this.key) {
    const data = fs.readFileSync(path.join(this.root, name, file));
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(`${name}/${file}`));
    cipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
  }
  meta(name) { return JSON.parse(this.load(name, 'meta')); }

  begin(gatewayId, operationId, scope) {
    const name = nameFor(gatewayId, operationId, scope);
    const meta = { expiresAt: this.now() + TTL, status: 'partial', reason: 'unfinished',
      unknownTail: true, stdoutBytes: 0, stderrBytes: 0, stdout: [], stderr: [] };
    const save = () => this.write(name, 'meta', Buffer.from(JSON.stringify(meta)));
    const failed = reason => ({ append() {}, finish: ({ stopReason, unknownTail }) => ({ ...unavailable(reason), stopReason, unknownTail }) });
    try {
      if (!this.key) return failed('storage');
      if (this.count >= 256) return failed('quota');
      fs.mkdirSync(path.join(this.root, name), { mode: 0o700 });
      this.count++;
      save();
    } catch { return failed('storage'); }
    const pending = { stdout: '', stderr: '' };
    let reason;
    const flush = (stream, final) => {
      if (reason) return;
      try {
        while (pending[stream] && (final || Buffer.byteLength(pending[stream]) >= BLOCK)) {
          if (this.now() >= meta.expiresAt) { reason = 'expired'; return; }
          const text = truncateUtf8(pending[stream], BLOCK);
          const bytes = Buffer.from(text);
          if (this.used + bytes.length > this.quota) { reason = 'quota'; return; }
          this.used += bytes.length;
          this.write(name, `${stream}-${meta[stream].length}`, bytes, this.blockKey(scope));
          pending[stream] = pending[stream].slice(text.length);
          meta[stream].push(bytes.length);
          meta[`${stream}Bytes`] += bytes.length;
          save();
        }
      } catch { reason = 'storage'; }
    };
    return {
      append(stream, text) {
        if (reason) return;
        pending[stream] += text;
        flush(stream, false);
      },
      finish: ({ stopReason, unknownTail }) => {
        for (const stream of streams) flush(stream, true);
        if (this.now() >= meta.expiresAt) return { status: 'expired', stopReason, unknownTail };
        Object.assign(meta, { status: reason || stopReason || unknownTail ? 'partial' : 'complete',
          reason: reason || stopReason || (unknownTail ? 'unknown_tail' : null), stopReason, unknownTail });
        try { save(); } catch { return { ...unavailable('storage'), stopReason, unknownTail }; }
        const { stdout, stderr, ...receipt } = meta;
        return receipt;
      },
    };
  }

  read(gatewayId, { operationId, outputScope, stream, offsetBytes, maxBytes = PAGE }, privateWindow = false) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 4 || maxBytes > PAGE || !streams.includes(stream) || !Number.isSafeInteger(offsetBytes) || offsetBytes < 0) return unavailable('invalid_page');
    const name = nameFor(gatewayId, operationId, outputScope);
    try {
      const meta = this.meta(name);
      if (this.now() >= meta.expiresAt) return { status: 'expired' };
      if (offsetBytes > meta[`${stream}Bytes`]) return unavailable('invalid_page');
      // Private controller-only lookaround. Byte slices can start in the
      // middle of a scalar; decode only the requested, aligned page.
      const pad = privateWindow ? PAGE : 0;
      const first = Math.max(0, offsetBytes - pad), last = offsetBytes + maxBytes + pad + 1; // inspect first excluded byte for UTF-8 alignment
      const slices = [];
      let position = 0;
      for (const [i, size] of meta[stream].entries()) {
        if (position >= last) break;
        if (position + size > first) {
          const bytes = this.load(name, `${stream}-${i}`, this.blockKey(outputScope));
          if (bytes.length !== size) return unavailable('invalid_page');
          slices.push(bytes.subarray(Math.max(0, first - position), last - position));
        }
        position += size;
      }
      const window = Buffer.concat(slices), start = offsetBytes - first;
      if ((window[start] & 192) === 128) return unavailable('invalid_page');
      let stop = Math.min(start + maxBytes, window.length);
      while ((window[stop] & 192) === 128) stop--;
      const text = window.toString('utf8', start, stop);
      const end = first + stop;
      const context = privateWindow ? { before: window.toString('base64', 0, start),
        after: window.toString('base64', stop, stop + pad) } : {};
      const { stdout, stderr, ...receipt } = meta;
      return { ...receipt, ...context, stream, offsetBytes, text, nextOffsetBytes: end < meta[`${stream}Bytes`] ? end : null };
    } catch { return unavailable(); }
  }
}
