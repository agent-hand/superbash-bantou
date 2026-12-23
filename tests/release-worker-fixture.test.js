'use strict';
// worker の test 用 fixture（tests/helpers/worker-fixture.js・socket-holder.c）自体の確認。worker 本体の挙動は見ない。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { makeTmp, rmTmp } = require('./helpers/env');
const fx = require('./helpers/worker-fixture');

const SUPPORTED = process.platform === 'darwin' || process.platform === 'linux';
const HOLDER = SUPPORTED ? fx.buildHolder() : null;
const SKIP = SUPPORTED && HOLDER ? false : 'cc が無い、または darwin・linux 以外';
const JOB = 'job_00000000000000000000000000';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('holder: 要求の前は起動せず、要求で起動し、猶予の後に終了 0・socket は残り、もう一度の要求で 2 回目が起動する', { skip: SKIP }, async () => {
  const dir = makeTmp('rsfx-');
  let h;
  try {
    const cfg = await fx.makeWorkerConfig(dir, { idleGraceSeconds: 1 });
    h = await fx.startHolder({ holder: HOLDER, configPath: cfg.configPath, socketPaths: cfg.socketPaths, graceMs: 300 });
    const sock = cfg.socketPaths.a;
    assert.equal(h.runs(), 0);
    assert.equal(fs.existsSync(path.join(cfg.dataDir, 'ledger.sqlite')), false);
    assert.equal(fs.statSync(sock).isSocket(), true);
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);

    const r1 = await fx.ask(sock, 'status', { job_id: JOB });
    assert.equal(r1.reply?.error_code, 'job-not-found', `${JSON.stringify(r1)}\n${h.stderr()}`);
    assert.equal(h.runs(), 1);
    const e1 = await h.waitExit(1, 15000);
    assert.equal(e1.code, 0, h.stderr());
    assert.equal(h.currentPid(), null);
    assert.equal(fs.existsSync(sock), true); // 終了後も socket file は残る
    assert.match(h.stderr(), /release-service: 起動した（要求時起動）/);
    assert.match(h.stderr(), /release-service: 止める（idle）/);

    const r2 = await fx.ask(sock, 'status', { job_id: JOB });
    assert.equal(r2.reply?.error_code, 'job-not-found', `${JSON.stringify(r2)}\n${h.stderr()}`);
    assert.equal(h.runs(), 2);
    const e2 = await h.waitExit(2, 15000);
    assert.equal(e2.code, 0);
    assert.equal(h.exits().length, 2);
  } finally {
    if (h) await h.stop();
    rmTmp(dir);
  }
});

test('常駐の worker: spawnWorkerDirect で起動し、put の小分け送信・get・readLedger が動く', { skip: SKIP }, async () => {
  const dir = makeTmp('rsfx-');
  let w;
  try {
    const cfg = await fx.makeWorkerConfig(dir);
    w = fx.spawnWorkerDirect({ configPath: cfg.configPath });
    const sock = cfg.socketPaths.a;
    let up;
    for (let i = 0; i < 100 && !up; i++) {
      const r = await fx.ask(sock, 'status', { job_id: JOB }, { timeoutMs: 2000 });
      if (r.reply) up = r;
      else await sleep(100);
    }
    assert.equal(up?.reply?.error_code, 'job-not-found', 'worker が応答しない');

    // 入力: macOS では合成の cli-archive（zip）、それ以外は適当な bytes。
    let body = Buffer.from('synthetic-archive-fixture');
    if (process.platform === 'darwin') {
      body = await fx.syntheticCli(dir);
      assert.equal(body.subarray(0, 2).toString(), 'PK');
    }
    const p = await fx.ask(sock, 'prepare-upload', { project: 'demo', version: '1.0.0', kind: 'cli-archive', bytes: body.length, sha256: sha(body) });
    assert.equal(p.reply?.ok, true, JSON.stringify(p));
    const url = p.reply.upload.url;

    const t0 = Date.now();
    assert.equal(await fx.put(cfg.port, url, body, { chunkBytes: Math.ceil(body.length / 4), delayMs: 60 }), 201);
    assert.ok(Date.now() - t0 >= 150, '小分けに間を空けて送られていない'); // 4 分割 × 60ms

    const g = await fx.get(cfg.port, url);
    assert.equal(g.status, 405);
    assert.ok(Buffer.isBuffer(g.body));

    const led = fx.readLedger(cfg.dataDir);
    assert.deepEqual(Object.keys(led).sort(), ['audit', 'downloads', 'jobs', 'uploads']);
    assert.equal(led.uploads.length, 1);
    const ids = led.audit.map((a) => a.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  } finally {
    if (w) {
      w.child.kill('SIGTERM');
      const d = await w.done;
      assert.equal(typeof d.stderr, 'string');
    }
    rmTmp(dir);
  }
});

test('stop: 動いている worker と holder が残らず、socket file と一時 dir が消える', { skip: SKIP }, async () => {
  const dir = makeTmp('rsfx-');
  let h;
  try {
    const cfg = await fx.makeWorkerConfig(dir, { sockets: [{ name: 'a', principal: 'alice' }, { name: 'b', principal: 'alice' }], idleGraceSeconds: 60 });
    h = await fx.startHolder({ holder: HOLDER, configPath: cfg.configPath, socketPaths: cfg.socketPaths, graceMs: 60000 });
    const r = await fx.ask(cfg.socketPaths.b, 'status', { job_id: JOB });
    assert.equal(r.reply?.error_code, 'job-not-found', `${JSON.stringify(r)}\n${h.stderr()}`);
    const pid = h.currentPid();
    assert.equal(typeof pid, 'number'); // 猶予が長いので、まだ動いている
    await h.stop();
    assert.equal(h.currentPid(), null);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    for (const p of Object.values(cfg.socketPaths)) assert.equal(fs.existsSync(p), false);
    assert.ok(h.exits().length >= 1);
  } finally {
    if (h) await h.stop();
    rmTmp(dir);
  }
  assert.equal(fs.existsSync(dir), false);
});
