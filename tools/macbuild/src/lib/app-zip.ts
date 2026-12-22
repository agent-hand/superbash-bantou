// zip32 の一覧・検査・展開・再 zip。内容全体を memory に溜めない。
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, createDeflateRaw } from 'node:zlib';
import { UsageError } from './errors.ts';

const ZIP32_MAX = 0xffffffff;
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n & 1) ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crcUpdate(crc, bytes) {
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return crc >>> 0;
}
function invalid(message) { return new UsageError(`zip の形が不正: ${message}`); }
function readAt(fd, length, position, size) {
  if (!Number.isSafeInteger(position) || position < 0 || position + length > size) throw invalid('範囲外');
  const b = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, b, done, length - done, position + done);
    if (!n) throw invalid('途中で終わっている');
    done += n;
  }
  return b;
}
function checkExtra(extra) {
  let at = 0;
  while (at < extra.length) {
    if (at + 4 > extra.length) throw invalid('extra field');
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    if (id === 1) throw invalid('zip64 は使えない');
    at += 4 + length;
    if (at > extra.length) throw invalid('extra field');
  }
}
function entryName(bytes) {
  let name;
  try { name = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw invalid('名前は UTF-8 でなければならない'); }
  if (!name || /[\0\\]/.test(name) || name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw invalid('名前');
  const dir = name.endsWith('/');
  const parts = (dir ? name.slice(0, -1) : name).split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw invalid('名前の段');
  return { name, dir, parts };
}

/** central directory と local header を両方検査する。payload の CRC は inspectZip で検査。 */
function listZip(file, maxBytes, layout = 'app') {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size > maxBytes) throw invalid('大きさの上限を超えた');
    if (size < 22) throw invalid('終端が無い');
    const tailAt = Math.max(0, size - 22 - 65535);
    const tail = readAt(fd, size - tailAt, tailAt, size);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { end = i; break; }
    }
    if (end < 0) throw invalid('終端が無い');
    const e = tail.subarray(end);
    const count = e.readUInt16LE(10);
    const centralSize = e.readUInt32LE(12);
    const centralAt = e.readUInt32LE(16);
    if (e.readUInt16LE(4) || e.readUInt16LE(6) || e.readUInt16LE(8) !== count) throw invalid('分割 zip');
    if (!count || count === 65535 || centralAt === ZIP32_MAX || centralSize === ZIP32_MAX) throw invalid('空か zip64');
    if (centralAt + centralSize !== tailAt + end) throw invalid('central directory の範囲');
    const entries = [];
    const names = new Map();
    let at = centralAt;
    let expanded = 0;
    let root = null;
    const roots = [];
    const isAppName = (t) => t.endsWith('.app') && t !== '.app';
    for (let i = 0; i < count; i++) {
      const h = readAt(fd, 46, at, size);
      if (h.readUInt32LE(0) !== 0x02014b50) throw invalid('central header');
      const flags = h.readUInt16LE(8);
      const method = h.readUInt16LE(10);
      if ((flags & ~0x080e) || ![0, 8].includes(method)) throw invalid('暗号か未対応の圧縮');
      const compressed = h.readUInt32LE(20);
      const length = h.readUInt32LE(24);
      const nameLength = h.readUInt16LE(28);
      const extraLength = h.readUInt16LE(30);
      const commentLength = h.readUInt16LE(32);
      const localAt = h.readUInt32LE(42);
      if ([compressed, length, localAt].includes(ZIP32_MAX) || h.readUInt16LE(34)) throw invalid('zip64 か分割 zip');
      if (at + 46 + nameLength + extraLength + commentLength > centralAt + centralSize) throw invalid('central entry の範囲');
      const rawName = readAt(fd, nameLength, at + 46, size);
      const entry = entryName(rawName);
      checkExtra(readAt(fd, extraLength, at + 46 + nameLength, size));
      const mode = h.readUInt32LE(38) >>> 16;
      const kind = mode & 0o170000;
      if (kind === 0o120000) throw invalid('symlink は使えない');
      if (kind && kind !== (entry.dir ? 0o040000 : 0o100000)) throw invalid('file の種類');
      if (entry.dir && length !== 0) throw invalid('dir に内容がある');
      const canonical = entry.parts.join('/').normalize('NFD').toLowerCase();
      if (names.has(canonical)) throw invalid('名前が重複している');
      names.set(canonical, entry.dir);
      const top = entry.parts[0];
      // layout: 'app' は頂が 1 つの Name.app/、'dir' は頂が 1 つの dir（名前は問わない）。
      // 'apps' は頂が複数の Name.app/（どの app を許すかは呼ぶ側が照合する）。
      if (layout === 'apps' ? !isAppName(top) || (entry.parts.length === 1 && !entry.dir) : (layout === 'app' && !isAppName(top)) || (root !== null && root !== top) || (entry.parts.length === 1 && !entry.dir)) throw invalid(layout === 'app' ? '頂は 1 つの Name.app/' : layout === 'apps' ? '頂は Name.app/ だけ' : '頂は 1 つの dir');
      if (!roots.includes(top)) roots.push(top);
      root = top;
      expanded += length;
      if (expanded > maxBytes) throw invalid('展開後の大きさの上限を超えた');
      const local = readAt(fd, 30, localAt, size);
      if (local.readUInt32LE(0) !== 0x04034b50 || local.readUInt16LE(6) !== flags || local.readUInt16LE(8) !== method) throw invalid('local header が一致しない');
      const ln = local.readUInt16LE(26), le = local.readUInt16LE(28);
      if (!readAt(fd, ln, localAt + 30, size).equals(rawName)) throw invalid('local の名前が一致しない');
      checkExtra(readAt(fd, le, localAt + 30 + ln, size));
      const dataAt = localAt + 30 + ln + le;
      if (dataAt + compressed > centralAt) throw invalid('payload の範囲');
      if (!(flags & 8) && (local.readUInt32LE(14) !== h.readUInt32LE(16) || local.readUInt32LE(18) !== compressed || local.readUInt32LE(22) !== length)) throw invalid('local の大きさか CRC が一致しない');
      entries.push({ ...entry, mode, method, compressed, length, crc: h.readUInt32LE(16), localAt, dataAt });
      at += 46 + nameLength + extraLength + commentLength;
    }
    if (at !== centralAt + centralSize) throw invalid('central directory の長さ');
    for (const entry of entries) {
      for (let i = 1; i < entry.parts.length; i++) {
        const parent = entry.parts.slice(0, i).join('/').normalize('NFD').toLowerCase();
        if (names.get(parent) === false) throw invalid('file を親 dir にしている');
      }
    }
    const ranges = [...entries].sort((a, b) => a.localAt - b.localAt);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i].localAt < ranges[i - 1].dataAt + ranges[i - 1].compressed) throw invalid('payload の範囲が重なる');
    }
    return { root: roots[0] ?? root, roots, entries };
  } finally { fs.closeSync(fd); }
}

/** destination は呼ぶ側が作った空の作業 dir。省略時も全内容と CRC を検査する。 */
async function inspectZip(file, { maxBytes = 4 * 1024 ** 3, destination, layout = 'app' } = {}) {
  const archive = listZip(file, maxBytes, layout);
  for (const entry of archive.entries) {
    const target = destination ? path.resolve(destination, ...entry.parts) : null;
    if (target && !target.startsWith(path.resolve(destination) + path.sep)) throw invalid('展開先の外');
    if (target) fs.mkdirSync(entry.dir ? target : path.dirname(target), { recursive: true, mode: 0o700 });
    let length = 0, crc = 0xffffffff;
    const check = new Transform({
      transform(chunk, encoding, callback) {
        length += chunk.length;
        if (length > entry.length || length > maxBytes) return callback(invalid('展開後の大きさ'));
        crc = crcUpdate(crc, chunk);
        callback(null, chunk);
      },
    });
    const sink = target && !entry.dir
      ? fs.createWriteStream(target, { flags: 'wx', mode: 0o600 })
      : new Writable({ write(chunk, encoding, callback) { callback(); } });
    const input = entry.compressed
      ? fs.createReadStream(file, { start: entry.dataAt, end: entry.dataAt + entry.compressed - 1 })
      : Readable.from([]);
    try {
      if (entry.method === 8) await pipeline(input, createInflateRaw(), check, sink);
      else await pipeline(input, check, sink);
    } catch (error) {
      if (error instanceof UsageError) throw error;
      if (String(error.code || '').startsWith('Z_')) throw invalid('圧縮データ');
      throw error;
    }
    if (length !== entry.length || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) throw invalid('長さか CRC が一致しない');
    if (target && !entry.dir) fs.chmodSync(target, (entry.mode & 0o777) || 0o600);
  }
  return archive;
}

/** 署名後の app を zip32 に戻す。mode と実行権限を保持し、symlink は作らない。 */
async function packApp(app, output) {
  const items = [];
  const walk = (p, name) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) throw invalid('再 zip の file の種類');
    items.push({ p, name: name + (st.isDirectory() ? '/' : ''), dir: st.isDirectory(), mode: st.mode });
    if (st.isDirectory()) for (const namePart of fs.readdirSync(p).sort()) walk(path.join(p, namePart), name + '/' + namePart);
  };
  // app は 1 つの path か、頂に並べる複数の path。
  for (const a of Array.isArray(app) ? app : [app]) walk(a, path.basename(a));
  if (items.length >= 65535) throw invalid('再 zip に zip64 が必要');
  const fd = fs.openSync(output, 'wx', 0o600);
  let offset = 0;
  const central = [];
  const write = (b) => {
    if (offset + b.length >= ZIP32_MAX) throw invalid('再 zip に zip64 が必要');
    let at = 0;
    while (at < b.length) {
      const n = fs.writeSync(fd, b, at, b.length - at);
      if (!n) throw new Error('zip を書けない');
      at += n;
    }
    offset += b.length;
  };
  try {
    for (const item of items) {
      const name = Buffer.from(item.name, 'utf8');
      if (name.length > 65535) throw invalid('名前が長すぎる');
      const localAt = offset;
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4);
      h.writeUInt16LE(0x0808, 6); h.writeUInt16LE(item.dir ? 0 : 8, 8);
      h.writeUInt16LE(0x21, 12); h.writeUInt16LE(name.length, 26);
      write(h); write(name);
      const dataAt = offset;
      let length = 0, crc = 0xffffffff;
      if (!item.dir) {
        const check = new Transform({ transform(chunk, encoding, callback) {
          length += chunk.length;
          if (length >= ZIP32_MAX) return callback(invalid('再 zip に zip64 が必要'));
          crc = crcUpdate(crc, chunk); callback(null, chunk);
        } });
        const sink = new Writable({ write(chunk, encoding, callback) {
          try { write(chunk); callback(); } catch (error) { callback(error); }
        } });
        await pipeline(fs.createReadStream(item.p), check, createDeflateRaw(), sink);
      }
      crc = (crc ^ 0xffffffff) >>> 0;
      const compressed = offset - dataAt;
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(compressed, 8); descriptor.writeUInt32LE(length, 12);
      write(descriptor);
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(20, 6);
      c.writeUInt16LE(0x0808, 8); c.writeUInt16LE(item.dir ? 0 : 8, 10); c.writeUInt16LE(0x21, 14);
      c.writeUInt32LE(crc, 16); c.writeUInt32LE(compressed, 20); c.writeUInt32LE(length, 24);
      c.writeUInt16LE(name.length, 28); c.writeUInt32LE(((item.mode & 0xffff) * 65536 + (item.dir ? 16 : 0)) >>> 0, 38);
      c.writeUInt32LE(localAt, 42); central.push(c, name);
    }
    const centralAt = offset;
    for (const bytes of central) write(bytes);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(items.length, 8); end.writeUInt16LE(items.length, 10);
    end.writeUInt32LE(offset - centralAt, 12); end.writeUInt32LE(centralAt, 16); write(end);
    return output;
  } finally { fs.closeSync(fd); }
}

export { inspectZip, packApp };
