'use strict';
// 受け渡し口の receiver.activity()（docs/on-demand-signing.md 3 章）: worker の生存の理由（途中の送受信・有効な受け渡しの期限）。
// 127.0.0.1 の一時の port だけを使う。実物の service・LAN には接続しない。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');

const { makeTmp, rmTmp } = require('./helpers/env');
const { normalizeConfig } = require('../service/src/config.ts');
const { createCore } = require('../service/src/core.ts');
const { startReceiver } = require('../service/src/receiver.ts');
const { createRunner } = require('../service/src/runner.ts');
const { openStore } = require('../service/src/store.ts');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const SIGNED = Buffer.from('signed-artifact-activity');

async function withParts(fn, { socketIdleMs } = {}) {
  const dir = makeTmp('rsv-act-');
  const clock = { t: Date.parse('2026-01-01T00:00:00Z') };
  const now = () => new Date(clock.t);
  const config = normalizeConfig({
    dataDir: path.join(dir, 'data'),
    sockets: [{ path: path.join(dir, 'a.sock'), principal: 'alice' }],
    upload: { listen: { host: '127.0.0.1', port: 0 }, publicBase: 'https://upload.example.invalid', ttlSeconds: 600 },
    projects: {
      demo: { kinds: ['app-archive'], maxBytes: 1 << 20, signing: { method: 'adhoc' }, grants: { alice: ['upload', 'verify'] }, distribution: { channel: 'verification', visibility: 'public', returnUrls: true } },
    },
  });
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = openStore(path.join(config.dataDir, 'ledger.sqlite'), { now });
  const executors = {
    signing: async () => ({ signing: { method: 'adhoc', verified: false } }),
    verifying: async (ctx) => {
      const out = path.join(config.dataDir, 'work', ctx.job.id, 'out');
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'out.zip'), SIGNED);
      return { signing: { verified: true }, artifacts: [{ name: 'out.zip', sha256: sha(SIGNED), bytes: SIGNED.length }] };
    },
  };
  const runner = createRunner({ config, store, executors });
  const core = createCore({ config, store, now, wake: () => runner.wake() });
  const receiver = await startReceiver({ config, store, now, ...(socketIdleMs ? { socketIdleMs } : {}) });
  runner.recover();
  runner.wake();
  const call = (op, args) => core.handle('alice', { v: 1, op, args });
  try {
    return await fn({ receiver, store, runner, clock, call });
  } finally {
    await receiver.close();
    runner.stop();
    store.close();
    rmTmp(dir);
  }
}

const prepare = (call, body, version = '1.0.0') => call('prepare-upload', { project: 'demo', version, kind: 'app-archive', bytes: body.length, sha256: sha(body) });

/** PUT を始め、前半だけ送って止める。finish() で残りを送り、status を返す。 */
function openPut(port, url, body) {
  let resolve;
  const done = new Promise((r) => (resolve = r));
  const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: new URL(url).pathname, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length } }, (res) => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode }));
  });
  req.on('error', (e) => resolve({ status: 0, error: e.code }));
  req.on('close', () => resolve({ status: 0 }));
  const half = Math.floor(body.length / 2);
  req.write(body.subarray(0, half));
  return { done, finish: () => (req.end(body.subarray(half)), done) };
}

function get(port, url) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: new URL(url).pathname }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.code }));
  });
}

async function until(cond) {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('待っても条件が成り立たない');
}

test('activity: 何も無ければ inflight 0・leaseUntil null。形は 2 つの値だけで、token・URL を載せない', async () => {
  await withParts(async ({ receiver, call }) => {
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    const r = prepare(call, Buffer.from('synthetic-activity-0'));
    assert.equal(r.ok, true, JSON.stringify(r));
    const a = receiver.activity();
    assert.deepEqual(Object.keys(a).sort(), ['inflight', 'leaseUntil']);
    assert.equal(JSON.stringify(a).includes(new URL(r.upload.url).pathname.slice(3)), false);
  });
});

test('activity: 受付の期限が leaseUntil になり、複数あれば最も遅い期限。期限を過ぎた物は sweep を待たずに数えない', async () => {
  await withParts(async ({ receiver, clock, call, store }) => {
    const r1 = prepare(call, Buffer.from('synthetic-activity-1'), '1.0.0');
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: r1.expires_at });
    clock.t += 100 * 1000;
    const r2 = prepare(call, Buffer.from('synthetic-activity-2'), '1.0.1');
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.ok(r2.expires_at > r1.expires_at);
    assert.equal(receiver.activity().leaseUntil, r2.expires_at);
    // 1 つ目だけ期限切れ
    clock.t += 501 * 1000;
    assert.equal(receiver.activity().leaseUntil, r2.expires_at);
    // 両方とも期限切れ。台帳はまだ pending（sweep していない）
    clock.t += 100 * 1000;
    assert.equal(store.getUpload(r2.upload_id).state, 'pending');
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
  });
});

test('activity: PUT の受信の途中は inflight 1。確定すると inflight 0 に戻り、使い終えた受付は lease に数えない', async () => {
  await withParts(async ({ receiver, call, store }) => {
    const body = crypto.randomBytes(4096);
    const r = prepare(call, body);
    assert.equal(r.ok, true, JSON.stringify(r));
    const p = openPut(receiver.port, r.upload.url, body);
    await until(() => receiver.activity().inflight === 1);
    assert.equal((await p.finish()).status, 201);
    await until(() => receiver.activity().inflight === 0);
    assert.equal(store.getUpload(r.upload_id).state, 'finalized');
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
  });
});

test('activity: 取得の期限も leaseUntil になり、受け渡しが済むと消える。拒否した要求の後も inflight は 0 に戻る', async () => {
  await withParts(async ({ receiver, call, runner }) => {
    const body = Buffer.from('synthetic-activity-dl');
    const r = prepare(call, body);
    const p = openPut(receiver.port, r.upload.url, body);
    assert.equal((await p.finish()).status, 201);
    const s = call('submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: r.upload_id });
    assert.equal(s.ok, true, JSON.stringify(s));
    await runner.idle();
    assert.equal(call('status', { job_id: s.job_id }).state, 'succeeded');
    await until(() => receiver.activity().inflight === 0);
    assert.equal(receiver.activity().leaseUntil, null);
    const d = call('prepare-download', { job_id: s.job_id });
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: d.expires_at });
    // 知らない token・無い path は拒否。数は残らない
    assert.equal((await get(receiver.port, 'https://upload.example.invalid/d/' + crypto.randomBytes(32).toString('base64url'))).status, 404);
    assert.notEqual((await get(receiver.port, 'https://upload.example.invalid/nope')).status, 200);
    await until(() => receiver.activity().inflight === 0);
    assert.equal(receiver.activity().leaseUntil, d.expires_at);
    const got = await get(receiver.port, d.download.url);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, SIGNED);
    await until(() => receiver.activity().inflight === 0);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
  });
});

test('activity: 止まった送信は無通信の時間で切られ、inflight は 0 に戻る（worker を生かし続けない）', async () => {
  await withParts(async ({ receiver, call, store }) => {
    const body = crypto.randomBytes(4096);
    const r = prepare(call, body);
    assert.equal(r.ok, true, JSON.stringify(r));
    const p = openPut(receiver.port, r.upload.url, body);
    await until(() => receiver.activity().inflight === 1);
    // 残りを送らない
    const end = await p.done;
    assert.notEqual(end.status, 201);
    await until(() => receiver.activity().inflight === 0);
    assert.notEqual(store.getUpload(r.upload_id).state, 'finalized');
    assert.notEqual(store.getUpload(r.upload_id).state, 'receiving');
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
  }, { socketIdleMs: 200 });
});

test('activity: 受け渡し口を閉じた後は、有効な受付が残っていても { inflight: 0, leaseUntil: null }（台帳を読まない）', async () => {
  await withParts(async ({ receiver, call }) => {
    const r = prepare(call, crypto.randomBytes(64));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(receiver.activity().leaseUntil, r.expires_at);
    await receiver.close();
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
  });
});

test('activity: 受け渡し口を 2 回閉じても投げず、どちらも終わる', async () => {
  await withParts(async ({ receiver }) => {
    await receiver.close();
    await receiver.close();
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
  });
});
