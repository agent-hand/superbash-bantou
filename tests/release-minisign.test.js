'use strict';
// Tauri updater の更新アセットの署名（minisign 互換）: 合成の鍵で、暗号化した秘密鍵の読み取り・署名・検証・拒否を確かめる。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { makeTmp, rmTmp } = require('./helpers/env');
const { MinisignError, readSecretKey, readPublicKey, publicKeyText, scryptParams, signFile, verifyFile } = require('../service/src/minisign.ts');

const OPS = 1048576n;
const MEM = 33554432n;

/** rsign と同じ形の秘密鍵（password があれば scrypt で暗号化）を、Tauri の形（text の base64）で作る。 */
function makeKey(password) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(16);
  const pk = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const keyId = crypto.randomBytes(8);
  const salt = crypto.randomBytes(32);
  const body = Buffer.concat([keyId, seed, pk, Buffer.alloc(32)]);
  const head = Buffer.alloc(54);
  head.write('Ed', 0, 'latin1');
  head.write('B2', 4, 'latin1');
  if (password !== null) {
    head.write('Sc', 2, 'latin1');
    salt.copy(head, 6);
    head.writeBigUInt64LE(OPS, 38);
    head.writeBigUInt64LE(MEM, 46);
    const { N, r, p } = scryptParams(OPS, MEM);
    const stream = crypto.scryptSync(Buffer.from(password, 'utf8'), salt, body.length, { N, r, p, maxmem: 1 << 27 });
    for (let i = 0; i < body.length; i++) body[i] ^= stream[i];
  }
  const text = `untrusted comment: rsign encrypted secret key\n${Buffer.concat([head, body]).toString('base64')}\n`;
  return { secret: Buffer.from(text).toString('base64'), pub: publicKeyText({ keyId, publicKey: pk }), seed, keyId };
}

test('minisign: scrypt の値は libsodium と同じ決め方（rsign の既定は N=2^15・r=8・p=1）', () => {
  assert.deepEqual(scryptParams(OPS, MEM), { N: 32768, r: 8, p: 1 });
  assert.deepEqual(scryptParams(524288n, 16777216n), { N: 16384, r: 8, p: 1 });
  assert.throws(() => scryptParams(1n << 40n, 1n << 50n), MinisignError);
});

test('minisign: 暗号化した秘密鍵で署名し、公開鍵で通る。text の形と base64 の形のどちらも読める', () => {
  const dir = makeTmp('msg-');
  try {
    const k = makeKey('pw-1');
    const file = path.join(dir, 'a.tar.gz');
    fs.writeFileSync(file, crypto.randomBytes(3 << 20));
    const secret = readSecretKey(k.secret, 'pw-1');
    assert.deepEqual([...secret.keyId], [...k.keyId]);
    const s = signFile(file, secret, { fileName: 'a.tar.gz', timestamp: 1700000000 });
    const lines = s.text.split('\n');
    assert.equal(lines.length, 5);
    assert.match(lines[0], /^untrusted comment: /);
    assert.equal(lines[2], 'trusted comment: timestamp:1700000000\tfile:a.tar.gz');
    assert.equal(Buffer.from(lines[1], 'base64').subarray(0, 2).toString(), 'ED');
    assert.equal(Buffer.from(s.encoded, 'base64').toString(), s.text);
    assert.deepEqual(verifyFile(file, s.encoded, k.pub), { trustedComment: 'timestamp:1700000000\tfile:a.tar.gz', prehashed: true });
    assert.deepEqual(verifyFile(file, s.text, readPublicKey(Buffer.from(k.pub, 'base64').toString())).prehashed, true);
    // 暗号化していない鍵も読める。
    const plain = makeKey(null);
    assert.equal(verifyFile(file, signFile(file, readSecretKey(plain.secret), { fileName: 'a.tar.gz' }).encoded, plain.pub).prehashed, true);
  } finally {
    rmTmp(dir);
  }
});

test('minisign: 違う password・壊れた鍵・違う公開鍵・改変した file と comment は止める。message に鍵の値を出さない', () => {
  const dir = makeTmp('msg-');
  try {
    const k = makeKey('pw-1');
    const other = makeKey('pw-2');
    const file = path.join(dir, 'a.tar.gz');
    fs.writeFileSync(file, 'payload-1');
    const leak = (e) => {
      assert.ok(e instanceof MinisignError, String(e));
      for (const v of [k.seed.toString('base64'), k.seed.toString('hex'), 'pw-1', k.secret.slice(80, 120)]) assert.equal(e.message.includes(v), false);
      return true;
    };
    assert.throws(() => readSecretKey(k.secret, 'wrong'), leak);
    assert.throws(() => readSecretKey(k.secret, ''), leak);
    assert.throws(() => readSecretKey(k.secret.slice(0, -8), 'pw-1'), leak);
    assert.throws(() => readSecretKey('not a key', 'pw-1'), leak);
    const s = signFile(file, readSecretKey(k.secret, 'pw-1'), { fileName: 'a.tar.gz', timestamp: 1 });
    assert.throws(() => verifyFile(file, s.encoded, other.pub), /鍵の番号/);
    const sameId = publicKeyText({ keyId: k.keyId, publicKey: readPublicKey(other.pub).publicKey });
    assert.throws(() => verifyFile(file, s.encoded, sameId), /file と合わない/);
    assert.throws(() => verifyFile(file, s.text.replace('file:a.tar.gz', 'file:b.tar.gz'), k.pub), /trusted comment/);
    fs.writeFileSync(file, 'payload-2');
    assert.throws(() => verifyFile(file, s.encoded, k.pub), /file と合わない/);
    assert.throws(() => signFile(file, readSecretKey(k.secret, 'pw-1'), { fileName: '../x' }), /名前/);
  } finally {
    rmTmp(dir);
  }
});
