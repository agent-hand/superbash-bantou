// Tauri updater の更新アセットの署名（minisign 互換。rsign の暗号化した秘密鍵を読む）。外部の道具を使わず node:crypto だけで行う。
// 秘密鍵・password は戻り値の object の中だけに置き、message・log には載せない。

import crypto from 'node:crypto';
import fs from 'node:fs';

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const SK_BYTES = 158; // alg 2 + kdf 2 + chk 2 + salt 32 + ops 8 + mem 8 + (keyid 8 + sk 64 + chk 32)
const MAX_LOG2_N = 20;

export class MinisignError extends Error {}

const bad = (m) => new MinisignError(m);

/** minisign の text（先頭が untrusted comment）か、それを base64 にした物（Tauri の形）を、行に分ける。 */
function linesOf(input, what) {
  let s = String(input).trim();
  if (!s.startsWith('untrusted comment:')) {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(s)) throw bad(`${what} の形が違う`);
    s = Buffer.from(s, 'base64').toString('utf8').trim();
  }
  if (!s.startsWith('untrusted comment:')) throw bad(`${what} の形が違う`);
  return s.split(/\r?\n/);
}

function b64(line, bytes, what) {
  if (typeof line !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(line.trim())) throw bad(`${what} の形が違う`);
  const b = Buffer.from(line.trim(), 'base64');
  if (b.length !== bytes) throw bad(`${what} の長さが違う`);
  return b;
}

/** libsodium の scryptsalsa208sha256 と同じ決め方（opslimit・memlimit から N・r・p）。 */
export function scryptParams(opslimit, memlimit) {
  let ops = BigInt(opslimit);
  const mem = BigInt(memlimit);
  if (ops < 32768n) ops = 32768n;
  const r = 8n;
  let log2 = 1n;
  let p = 1n;
  if (ops < mem / 32n) {
    const maxN = ops / (r * 4n);
    for (; log2 < 63n; log2++) if (1n << log2 > maxN / 2n) break;
  } else {
    const maxN = mem / (r * 128n);
    for (; log2 < 63n; log2++) if (1n << log2 > maxN / 2n) break;
    let maxrp = ops / 4n / (1n << log2);
    if (maxrp > 0x3fffffffn) maxrp = 0x3fffffffn;
    p = maxrp / r;
  }
  if (log2 > BigInt(MAX_LOG2_N) || p < 1n || p > 16n) throw bad('秘密鍵の KDF の値が受け付ける範囲の外');
  return { N: 2 ** Number(log2), r: Number(r), p: Number(p) };
}

const privateOf = (seed) => crypto.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' });
const publicOf = (pk) => crypto.createPublicKey({ key: Buffer.concat([SPKI, pk]), format: 'der', type: 'spki' });
const rawPublic = (priv) => crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(SPKI.length);

/**
 * 秘密鍵（rsign / minisign。暗号化あり・なし）を読む。password が違う・壊れている時は、理由を分けずに止める。
 * 鍵の中の公開鍵と、秘密鍵から導いた公開鍵が合う事で確かめる。
 */
export function readSecretKey(input, password = '') {
  const lines = linesOf(input, '秘密鍵');
  const raw = b64(lines[1], SK_BYTES, '秘密鍵');
  if (raw.subarray(0, 2).toString('latin1') !== 'Ed') throw bad('秘密鍵の方式が違う');
  const kdf = raw.subarray(2, 4);
  const body = Buffer.from(raw.subarray(54));
  if (kdf.toString('latin1') === 'Sc') {
    const { N, r, p } = scryptParams(raw.readBigUInt64LE(38), raw.readBigUInt64LE(46));
    const stream = crypto.scryptSync(Buffer.from(String(password), 'utf8'), raw.subarray(6, 38), body.length, { N, r, p, maxmem: 128 * N * r * (p + 1) + (1 << 20) });
    for (let i = 0; i < body.length; i++) body[i] ^= stream[i];
    stream.fill(0);
  } else if (!(kdf[0] === 0 && kdf[1] === 0)) {
    throw bad('秘密鍵の KDF が違う');
  }
  const keyId = Buffer.from(body.subarray(0, 8));
  const seed = body.subarray(8, 40);
  const pk = Buffer.from(body.subarray(40, 72));
  let key;
  try {
    key = privateOf(seed);
  } finally {
    // 下で body を消す
  }
  const ok = crypto.timingSafeEqual(rawPublic(key), pk);
  body.fill(0);
  if (!ok) throw bad('秘密鍵が読めない（password が違うか、壊れている）');
  return { keyId, key, publicKey: pk };
}

/** 公開鍵（minisign の text か、その base64）。 */
export function readPublicKey(input) {
  const lines = linesOf(input, '公開鍵');
  const raw = b64(lines[1], 42, '公開鍵');
  if (raw.subarray(0, 2).toString('latin1') !== 'Ed') throw bad('公開鍵の方式が違う');
  return { keyId: Buffer.from(raw.subarray(2, 10)), publicKey: Buffer.from(raw.subarray(10)) };
}

/** 公開鍵の text を base64 にした物（Tauri の pubkey の形）。 */
export function publicKeyText(k) {
  const text = `untrusted comment: minisign public key: ${Buffer.from(k.keyId).reverse().toString('hex').toUpperCase()}\n${Buffer.concat([Buffer.from('Ed'), k.keyId, k.publicKey]).toString('base64')}\n`;
  return Buffer.from(text, 'utf8').toString('base64');
}

function blake2b(file) {
  const h = crypto.createHash('blake2b512');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest();
}

/**
 * file に署名し、minisign の署名の text と、その base64（Tauri の .sig と latest.json の signature の形）を返す。
 * prehash（ED）の方式。trusted comment は Tauri と同じ `timestamp:<秒>\tfile:<名前>`。
 */
export function signFile(file, secret, { fileName, timestamp = Math.floor(Date.now() / 1000) } = {}) {
  const name = String(fileName ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(name)) throw bad('署名に書く file の名前が不正');
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw bad('署名に書く時刻が不正');
  const sig = crypto.sign(null, blake2b(file), secret.key);
  const comment = `timestamp:${timestamp}\tfile:${name}`;
  const global = crypto.sign(null, Buffer.concat([sig, Buffer.from(comment, 'utf8')]), secret.key);
  const text = `untrusted comment: signature from tauri secret key\n${Buffer.concat([Buffer.from('ED'), secret.keyId, sig]).toString('base64')}\ntrusted comment: ${comment}\n${global.toString('base64')}\n`;
  return { text, encoded: Buffer.from(text, 'utf8').toString('base64'), trustedComment: comment };
}

/** 署名を公開鍵で確かめる。通れば trusted comment を返し、通らなければ止める。 */
export function verifyFile(file, signature, publicKey) {
  const pub = typeof publicKey === 'string' ? readPublicKey(publicKey) : publicKey;
  const lines = linesOf(signature, '署名');
  const raw = b64(lines[1], 74, '署名');
  const alg = raw.subarray(0, 2).toString('latin1');
  if (alg !== 'ED' && alg !== 'Ed') throw bad('署名の方式が違う');
  if (!raw.subarray(2, 10).equals(pub.keyId)) throw bad('署名の鍵の番号が公開鍵と違う');
  if (typeof lines[2] !== 'string' || !lines[2].startsWith('trusted comment: ')) throw bad('署名の形が違う');
  const comment = lines[2].slice('trusted comment: '.length);
  const global = b64(lines[3], 64, '署名');
  const sig = raw.subarray(10);
  const key = publicOf(pub.publicKey);
  const message = alg === 'ED' ? blake2b(file) : fs.readFileSync(file);
  if (!crypto.verify(null, message, key, sig)) throw bad('署名が file と合わない');
  if (!crypto.verify(null, Buffer.concat([sig, Buffer.from(comment, 'utf8')]), key, global)) throw bad('署名の trusted comment が合わない');
  return { trustedComment: comment, prehashed: alg === 'ED' };
}
