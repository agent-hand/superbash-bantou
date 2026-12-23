'use strict';
// 受け渡し口（receiver）の拒否・失敗の経路。各 case で HTTP の status・台帳の state・終わった後の receiver.activity() を確かめる。
// 契約: inflight は 0 に戻る。leaseUntil は、使える lease が残る時は元の expires_at、無ければ null（docs/on-demand-signing.md 3 章）。
// 127.0.0.1 の一時の port だけを使う。実物の service・LAN には接続しない。token・body は合成値。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const { makeTmp, rmTmp } = require('./helpers/env');
const { normalizeConfig } = require('../service/src/config.ts');
const { createCore } = require('../service/src/core.ts');
const { startReceiver } = require('../service/src/receiver.ts');
const { createRunner } = require('../service/src/runner.ts');
const { openStore } = require('../service/src/store.ts');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const FAKE_TOKEN = 'Z'.repeat(43); // 発行していない合成の token（形だけ正しい）
const TTL_MS = 600 * 1000;

async function withParts(fn, { artifact = Buffer.from('synthetic-signed-artifact') } = {}) {
  const dir = makeTmp('rsv-err-');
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
      fs.writeFileSync(path.join(out, 'out.zip'), artifact);
      return { signing: { verified: true }, artifacts: [{ name: 'out.zip', sha256: sha(artifact), bytes: artifact.length }] };
    },
  };
  const runner = createRunner({ config, store, executors });
  const core = createCore({ config, store, now, wake: () => runner.wake() });
  const receiver = await startReceiver({ config, store, now });
  runner.recover();
  runner.wake();
  const call = (op, args) => core.handle('alice', { v: 1, op, args });
  try {
    return await fn({ receiver, store, runner, clock, call, artifact });
  } finally {
    await receiver.close();
    runner.stop();
    store.close();
    rmTmp(dir);
  }
}

const prepare = (call, body, version = '1.0.0') => call('prepare-upload', { project: 'demo', version, kind: 'app-archive', bytes: body.length, sha256: sha(body) });
const pathOf = (url) => new URL(url).pathname;

/** 1 回の要求。応答が無く切れたら status 0。 */
function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      res.on('error', (e) => resolve({ status: 0, error: e.code }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.code }));
    req.on('close', () => resolve({ status: 0 }));
    req.end(body);
  });
}
const put = (port, url, body, headers = {}) => request(port, 'PUT', pathOf(url), { body, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, ...headers } });
const get = (port, p) => request(port, 'GET', p);

/** PUT を始め、前半だけ送って止める。finish() で残りを送り、abort() で client から切る。 */
function openPut(port, url, body) {
  let resolve;
  const done = new Promise((r) => (resolve = r));
  const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: pathOf(url), headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length } }, (res) => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode }));
  });
  req.on('error', (e) => resolve({ status: 0, error: e.code }));
  req.on('close', () => resolve({ status: 0 }));
  const half = Math.floor(body.length / 2);
  req.write(body.subarray(0, half));
  return { done, finish: () => (req.end(body.subarray(half)), done), abort: () => req.destroy() };
}

/** 生の socket で、Content-Length より少ない body を送って半閉じにする。 */
function shortSocketPut(port, p, declared, partial) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(`PUT ${p} HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: ${declared}\r\n\r\n`);
      s.write(partial);
      s.end();
    });
    s.on('data', () => {});
    s.on('error', () => {});
    s.on('close', () => resolve());
  });
}

async function until(cond) {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('待っても条件が成り立たない');
}

const idle = (receiver) => until(() => receiver.activity().inflight === 0);
const reasons = (store) => store.auditRows().filter((r) => r.op === 'upload-rejected').map((r) => JSON.parse(r.detail).reason);

/** 監査と台帳に、token・URL の文字列が出ていない事。 */
function assertNoSecrets(store, ...issued) {
  const dump = JSON.stringify([store.auditRows(), ['pending', 'receiving', 'finalized', 'rejected', 'expired', 'deleted'].flatMap((s) => store.uploadsIn(s)), ['pending', 'used', 'revoked', 'expired'].flatMap((s) => store.downloadsIn(s))]);
  for (const u of issued) {
    const p = pathOf(u);
    assert.equal(dump.includes(u), false);
    assert.equal(dump.includes(p), false);
    assert.equal(dump.includes(p.slice(3)), false); // token 本体
  }
  assert.equal(dump.includes('upload.example.invalid'), false);
  assert.equal(dump.includes(FAKE_TOKEN), false);
}

/** 署名済み成果物まで進め、prepare-download の応答を返す。 */
async function readyDownload({ receiver, call, runner }, version = '1.0.0') {
  const body = Buffer.from('synthetic-input-' + version);
  const r = prepare(call, body, version);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((await put(receiver.port, r.upload.url, body)).status, 201);
  const s = call('submit', { project: 'demo', version, mode: 'verify', upload_id: r.upload_id });
  assert.equal(s.ok, true, JSON.stringify(s));
  await runner.idle();
  assert.equal(call('status', { job_id: s.job_id }).state, 'succeeded');
  const d = call('prepare-download', { job_id: s.job_id });
  assert.equal(d.ok, true, JSON.stringify(d));
  return { job_id: s.job_id, upload: r, d };
}

// ---- PUT ----

test('PUT: 知らない token は 404。発行済みの受付の lease は元のまま', async () => {
  await withParts(async ({ receiver, call, store }) => {
    const r = prepare(call, Buffer.from('synthetic-unknown'));
    assert.equal((await put(receiver.port, 'https://x.invalid/u/' + FAKE_TOKEN, Buffer.from('x'))).status, 404);
    await idle(receiver);
    assert.equal(store.getUpload(r.upload_id).state, 'pending');
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: r.expires_at });
    assertNoSecrets(store, r.upload.url);
  });
});

test('PUT: 確定の後の 2 回目は 409。state は finalized のまま、lease は無い', async () => {
  await withParts(async ({ receiver, call, store }) => {
    const body = Buffer.from('synthetic-used');
    const r = prepare(call, body);
    assert.equal((await put(receiver.port, r.upload.url, body)).status, 201);
    assert.equal((await put(receiver.port, r.upload.url, body)).status, 409);
    await idle(receiver);
    assert.equal(store.getUpload(r.upload_id).state, 'finalized');
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assertNoSecrets(store, r.upload.url);
  });
});

test('PUT: 期限切れの token は 410。state は expired、lease は外れる', async () => {
  await withParts(async ({ receiver, call, store, clock }) => {
    const body = Buffer.from('synthetic-expired');
    const r = prepare(call, body);
    clock.t += TTL_MS + 1000;
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null }); // sweep 前でも数えない
    assert.equal((await put(receiver.port, r.upload.url, body)).status, 410);
    await idle(receiver);
    assert.equal(store.getUpload(r.upload_id).state, 'expired');
    assert.ok(store.auditRows().some((a) => a.op === 'upload-expired' && a.subject === r.upload_id));
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assertNoSecrets(store, r.upload.url);
  });
});

test('PUT: Content-Length が宣言より大きい／chunked で宣言を超える は 413、小さい は 400。どれも rejected・lease 無し', async () => {
  await withParts(async ({ receiver, call, store }) => {
    const decl = Buffer.from('synthetic-size-0123');
    const cases = [
      { name: 'CL 大', status: 413, send: (url) => put(receiver.port, url, Buffer.concat([decl, Buffer.from('+extra')])) },
      { name: 'CL 小', status: 400, send: (url) => put(receiver.port, url, decl.subarray(0, decl.length - 1)) },
      { name: 'chunked 超過', status: 413, send: (url) => request(receiver.port, 'PUT', pathOf(url), { body: Buffer.concat([decl, Buffer.from('+extra')]), headers: { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' } }) },
    ];
    const urls = [];
    for (const [i, c] of cases.entries()) {
      const r = prepare(call, decl, '1.0.' + i);
      urls.push(r.upload.url);
      assert.equal((await c.send(r.upload.url)).status, c.status, c.name);
      await idle(receiver);
      assert.equal(store.getUpload(r.upload_id).state, 'rejected', c.name);
      assert.equal(store.getUpload(r.upload_id).path ?? null, null, c.name);
    }
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assert.deepEqual(reasons(store), ['size', 'size', 'size']);
    assertNoSecrets(store, ...urls);
  });
});

test('PUT: SHA-256 が違えば（大きさは同じ）422。rejected・lease 無し', async () => {
  await withParts(async ({ receiver, call, store }) => {
    const body = Buffer.from('synthetic-sha-aaaa');
    const r = prepare(call, body);
    assert.equal((await put(receiver.port, r.upload.url, Buffer.from('synthetic-sha-bbbb'))).status, 422);
    await idle(receiver);
    assert.equal(store.getUpload(r.upload_id).state, 'rejected');
    assert.deepEqual(reasons(store), ['sha256']);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assertNoSecrets(store, r.upload.url);
  });
});

test('PUT: 送信の途中で client が切断 / Content-Length より少なく送って閉じる → rejected(aborted)、inflight 0、lease 無し', async () => {
  await withParts(async ({ receiver, call, store }) => {
    const body = crypto.randomBytes(4096);
    const r1 = prepare(call, body, '1.0.0');
    const p = openPut(receiver.port, r1.upload.url, body);
    await until(() => receiver.activity().inflight === 1);
    p.abort();
    await idle(receiver);
    assert.equal(store.getUpload(r1.upload_id).state, 'rejected');
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });

    const r2 = prepare(call, body, '1.0.1');
    await shortSocketPut(receiver.port, pathOf(r2.upload.url), body.length, body.subarray(0, 100));
    await until(() => store.getUpload(r2.upload_id).state === 'rejected');
    await idle(receiver);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assert.deepEqual(reasons(store), ['aborted', 'aborted']);
    assert.equal(store.getUpload(r2.upload_id).path ?? null, null);
    assertNoSecrets(store, r1.upload.url, r2.upload.url);
  });
});

test('PUT: 同じ token への同時の 2 本目は 409。1 本目は 201 で確定、inflight 0、lease 無し', async () => {
  await withParts(async ({ receiver, call, store }) => {
    const body = crypto.randomBytes(4096);
    const r = prepare(call, body);
    const first = openPut(receiver.port, r.upload.url, body);
    await until(() => store.getUpload(r.upload_id).state === 'receiving');
    assert.equal((await put(receiver.port, r.upload.url, body)).status, 409);
    assert.equal(store.getUpload(r.upload_id).state, 'receiving'); // 2 本目が 1 本目を壊さない
    assert.equal((await first.finish()).status, 201);
    await idle(receiver);
    assert.equal(store.getUpload(r.upload_id).state, 'finalized');
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assertNoSecrets(store, r.upload.url);
  });
});

test('PUT: 同じ（製品・版・kind）で prepare-upload をやり直しても古い token は無効にならない（upload に再発行の無効化は無い）。lease は遅い方', async () => {
  await withParts(async ({ receiver, call, store, clock }) => {
    const body = Buffer.from('synthetic-reissue');
    const r1 = prepare(call, body);
    clock.t += 10 * 1000;
    const r2 = prepare(call, body);
    assert.notEqual(r1.upload_id, r2.upload_id);
    assert.ok(r2.expires_at > r1.expires_at);
    assert.equal(store.getUpload(r1.upload_id).state, 'pending');
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: r2.expires_at });
    assert.equal((await put(receiver.port, r1.upload.url, body)).status, 201); // 古い token も使える
    await idle(receiver);
    assert.equal(store.getUpload(r1.upload_id).state, 'finalized');
    assert.equal(store.getUpload(r2.upload_id).state, 'pending');
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: r2.expires_at }); // 残った lease は元の期限
    assert.equal((await put(receiver.port, r2.upload.url, body)).status, 201);
    await idle(receiver);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assertNoSecrets(store, r1.upload.url, r2.upload.url);
  });
});

// ---- GET ----

test('GET: 知らない token は 404。発行済みの取得の lease は元のまま', async () => {
  await withParts(async (ctx) => {
    const { receiver, store } = ctx;
    const { d } = await readyDownload(ctx);
    assert.equal((await get(receiver.port, '/d/' + FAKE_TOKEN)).status, 404);
    await idle(receiver);
    assert.equal(store.downloadsIn('pending').length, 1);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: d.expires_at });
    assertNoSecrets(store, d.download.url);
  });
});

test('GET: 使用済みの token（2 回目）は 409。used のまま、lease 無し', async () => {
  await withParts(async (ctx) => {
    const { receiver, store, artifact } = ctx;
    const { d } = await readyDownload(ctx);
    const first = await get(receiver.port, pathOf(d.download.url));
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, artifact);
    assert.equal((await get(receiver.port, pathOf(d.download.url))).status, 409);
    await idle(receiver);
    assert.equal(store.downloadsIn('used').length, 1);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assertNoSecrets(store, d.download.url);
  });
});

test('GET: 期限切れの token は 410。expired、lease 無し', async () => {
  await withParts(async (ctx) => {
    const { receiver, store, clock } = ctx;
    const { d } = await readyDownload(ctx);
    clock.t += TTL_MS + 1000;
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assert.equal((await get(receiver.port, pathOf(d.download.url))).status, 410);
    await idle(receiver);
    assert.equal(store.downloadsIn('expired').length, 1);
    assert.ok(store.auditRows().some((a) => a.op === 'download-expired' && a.subject === d.download_id));
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assertNoSecrets(store, d.download.url);
  });
});

test('GET: 取得の再発行で古い token は revoked（409）。lease は新しい期限', async () => {
  await withParts(async (ctx) => {
    const { receiver, store, call, clock } = ctx;
    const { d, job_id } = await readyDownload(ctx);
    clock.t += 10 * 1000;
    const d2 = call('prepare-download', { job_id });
    assert.equal(d2.ok, true, JSON.stringify(d2));
    assert.equal(store.downloadsIn('revoked').length, 1);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: d2.expires_at });
    assert.equal((await get(receiver.port, pathOf(d.download.url))).status, 409);
    await idle(receiver);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: d2.expires_at });
    assert.equal((await get(receiver.port, pathOf(d2.download.url))).status, 200);
    await idle(receiver);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assertNoSecrets(store, d.download.url, d2.download.url);
  });
});

test('token の取り違え: upload の token を /d/ に・download の token を /u/ に使うと 404。どちらの受付も pending のまま、lease は元のまま', async () => {
  await withParts(async (ctx) => {
    const { receiver, store, call } = ctx;
    const { d } = await readyDownload(ctx, '1.0.0');
    const body = Buffer.from('synthetic-cross');
    const u = prepare(call, body, '2.0.0');
    const latest = u.expires_at > d.expires_at ? u.expires_at : d.expires_at;
    const upToken = pathOf(u.upload.url).slice(3);
    const dlToken = pathOf(d.download.url).slice(3);
    assert.equal((await get(receiver.port, '/d/' + upToken)).status, 404);
    assert.equal((await request(receiver.port, 'PUT', '/u/' + dlToken, { body, headers: { 'Content-Length': body.length } })).status, 404);
    await idle(receiver);
    assert.equal(store.getUpload(u.upload_id).state, 'pending');
    assert.equal(store.downloadsIn('pending').length, 1);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: latest });
    assertNoSecrets(store, u.upload.url, d.download.url);
  });
});

test('GET: 受信の途中で client が切断 → download-aborted、used のまま（取り直しは再発行）、inflight 0、lease 無し', async () => {
  const big = crypto.randomBytes(8 << 20);
  await withParts(async (ctx) => {
    const { receiver, store, call } = ctx;
    const { d, job_id } = await readyDownload(ctx);
    await new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: receiver.port, path: pathOf(d.download.url) }, (res) => {
        assert.equal(res.statusCode, 200);
        res.once('data', () => (req.destroy(), resolve()));
      });
      req.on('error', () => {});
    });
    await until(() => store.auditRows().some((a) => a.op === 'download-aborted' && a.subject === d.download_id));
    await idle(receiver);
    assert.equal(store.downloadsIn('used').length, 1);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assert.equal((await get(receiver.port, pathOf(d.download.url))).status, 409);
    // 再発行すれば取り直せる
    const d2 = call('prepare-download', { job_id });
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: d2.expires_at });
    const again = await get(receiver.port, pathOf(d2.download.url));
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, big);
    await idle(receiver);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    assertNoSecrets(store, d.download.url, d2.download.url);
  }, { artifact: big });
});

// ---- 共通 ----

test('許していない method は 405、無い path は 404。受付は pending のまま・lease は元のまま・inflight 0', async () => {
  await withParts(async (ctx) => {
    const { receiver, store, call } = ctx;
    const { d } = await readyDownload(ctx, '1.0.0');
    const body = Buffer.from('synthetic-method');
    const u = prepare(call, body, '2.0.0');
    const latest = u.expires_at > d.expires_at ? u.expires_at : d.expires_at;
    const up = pathOf(u.upload.url);
    const dp = pathOf(d.download.url);
    for (const m of ['POST', 'DELETE', 'GET', 'PATCH', 'HEAD']) {
      assert.equal((await request(receiver.port, m, up, { body: m === 'POST' || m === 'PATCH' ? body : undefined })).status, 405, m + ' /u/');
    }
    for (const m of ['POST', 'DELETE', 'PUT', 'PATCH']) {
      assert.equal((await request(receiver.port, m, dp, { body: m === 'POST' || m === 'PUT' || m === 'PATCH' ? body : undefined })).status, 405, m + ' /d/');
    }
    for (const p of ['/', '/nope', '/u/', '/u/short', '/u/' + FAKE_TOKEN + '/x', '/d/short', '/d/' + FAKE_TOKEN + '/x', '/U/' + FAKE_TOKEN]) {
      assert.equal((await get(receiver.port, p)).status, 404, p);
    }
    await idle(receiver);
    assert.equal(store.getUpload(u.upload_id).state, 'pending');
    assert.equal(store.downloadsIn('pending').length, 1);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: latest });
    assertNoSecrets(store, u.upload.url, d.download.url);
  });
});

test('GET: 応答を受け取る前に client が切断（照合の途中を含む）→ 待ち続けずに download-aborted、served とは記録しない、inflight 0、取り直しは再発行', async () => {
  const big = crypto.randomBytes(8 << 20);
  await withParts(async (ctx) => {
    const { receiver, store, call } = ctx;
    const { d, job_id } = await readyDownload(ctx);
    const s = net.connect(receiver.port, '127.0.0.1', () => s.write(`GET ${pathOf(d.download.url)} HTTP/1.1\r\nHost: x\r\n\r\n`));
    s.on('error', () => {});
    await until(() => receiver.activity().inflight === 1);
    s.destroy();
    await until(() => store.auditRows().some((a) => a.op === 'download-aborted' && a.subject === d.download_id));
    await idle(receiver);
    assert.equal(store.auditRows().some((a) => a.op === 'download-served'), false);
    assert.equal(store.downloadsIn('used').length, 1);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
    const d2 = call('prepare-download', { job_id });
    const again = await get(receiver.port, pathOf(d2.download.url));
    assert.equal(again.status, 200);
    assert.equal(again.body.length, big.length);
    assert.deepEqual(again.body, big);
    await until(() => store.auditRows().some((a) => a.op === 'download-served' && a.subject === d2.download_id && JSON.parse(a.detail).bytes === big.length));
    await idle(receiver);
    assertNoSecrets(store, d.download.url, d2.download.url);
  }, { artifact: big });
});

test('GET: 0 byte の成果物も、応答の終了まで渡した時だけ download-served（空の body、1 回限り）', async () => {
  await withParts(async (ctx) => {
    const { receiver, store } = ctx;
    const { d } = await readyDownload(ctx);
    const got = await get(receiver.port, pathOf(d.download.url));
    assert.equal(got.status, 200);
    assert.equal(got.body.length, 0);
    await until(() => store.auditRows().some((a) => a.op === 'download-served' && a.subject === d.download_id));
    await idle(receiver);
    assert.equal(store.auditRows().some((a) => a.op === 'download-aborted'), false);
    assert.equal((await get(receiver.port, pathOf(d.download.url))).status, 409);
    assert.deepEqual(receiver.activity(), { inflight: 0, leaseUntil: null });
  }, { artifact: Buffer.alloc(0) });
});

test('sendAll: 閉じた応答へは何も書かず ended も立てない（0 byte でも served の根拠にならない）。応答の終了まで届いた時だけ ended', async () => {
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  const source = fs.readFileSync(path.join(__dirname, '../service/src/receiver.ts'), 'utf8');
  const start = source.indexOf('  function sendAll(');
  const end = source.indexOf('\n  }\n', start);
  assert.ok(start > 0 && end > start, 'sendAll が receiver.ts に無い');
  const sendAll = new Function(source.slice(start, end + 4) + '\nreturn sendAll;')();
  const fake = (destroyed) => {
    const res = new EventEmitter();
    res.destroyed = destroyed;
    res.written = 0;
    res.write = (chunk, cb) => { res.written += chunk.length; setImmediate(cb); return true; };
    res.end = (cb) => setImmediate(cb);
    return res;
  };
  for (const body of [[], [Buffer.alloc(1024)]]) {
    const gone = fake(true);
    assert.deepEqual(await sendAll(Readable.from(body), gone), { flushed: 0, ended: false });
    assert.equal(gone.written, 0);
    assert.equal(gone.listenerCount('close') + gone.listenerCount('drain'), 0);
  }
  const open = fake(false);
  assert.deepEqual(await sendAll(Readable.from([]), open), { flushed: 0, ended: true });
  const full = fake(false);
  assert.deepEqual(await sendAll(Readable.from([Buffer.alloc(1024)]), full), { flushed: 1024, ended: true });
  const failed = fake(false);
  failed.end = (cb) => setImmediate(() => cb(new Error('finished')));
  assert.deepEqual(await sendAll(Readable.from([]), failed), { flushed: 0, ended: false });
  const stalled = fake(false);
  stalled.write = (chunk, cb) => { setImmediate(() => cb(new Error('destroyed'))); return false; };
  assert.deepEqual(await sendAll(Readable.from([Buffer.alloc(1024)]), stalled), { flushed: 0, ended: false });
  assert.equal(stalled.listenerCount('close') + stalled.listenerCount('drain'), 0);
});
