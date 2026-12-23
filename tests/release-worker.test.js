// 署名 worker の要求時起動・自動終了（docs/on-demand-signing.md 2 章・3 章）を、launchd の代役（tests/helpers/socket-holder.c）で確かめる。
// 合成の設定と一時 dir だけを使う。実物の鍵・keychain・配備には触れない。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { makeTmp, rmTmp } = require('./helpers/env.js');
const fx = require('./helpers/worker-fixture.js');

const HOLDER = ['darwin', 'linux'].includes(process.platform) ? fx.buildHolder() : null;
const SKIP = HOLDER ? false : 'cc が無い、または対象外の OS';
const JOB = 'job_00000000000000000000000000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const status = (sock, opt) => fx.ask(sock, 'status', { job_id: JOB }, opt);

/** 一時 dir と holder を用意して fn を呼び、必ず片付ける。 */
async function withHolder(opt, fn) {
  const dir = makeTmp('rsw-');
  let h;
  try {
    const cfg = await fx.makeWorkerConfig(dir, { idleGraceSeconds: 1, ...opt.config });
    h = await fx.startHolder({ holder: HOLDER, configPath: cfg.configPath, socketPaths: cfg.socketPaths, graceMs: opt.graceMs ?? 300, env: opt.env });
    await fn({ dir, cfg, h });
  } finally {
    if (h) await h.stop();
    rmTmp(dir);
  }
}

test('設定と起動元の値の検査（activation・fd の一覧・猶予・idle の判定）', async () => {
  const { normalizeConfig } = await import('../service/src/config.ts');
  const { parseActivation, parseGrace } = await import('../service/src/worker.ts');
  const { isBusy } = await import('../service/src/app.ts');
  const dir = makeTmp('rsw-');
  try {
    const { raw } = await fx.makeWorkerConfig(dir);
    assert.equal(normalizeConfig(raw).activation, null); // 無ければ常駐
    assert.deepEqual(normalizeConfig({ ...raw, activation: { mode: 'launchd', idleGraceSeconds: 30 } }).activation, { mode: 'launchd', idleGraceSeconds: 30 });
    for (const a of [{ mode: 'systemd', idleGraceSeconds: 30 }, { mode: 'launchd' }, { mode: 'launchd', idleGraceSeconds: 0 }, { mode: 'launchd', idleGraceSeconds: 86401 }, { mode: 'launchd', idleGraceSeconds: 30, program: '/bin/sh' }, 'launchd']) {
      assert.throws(() => normalizeConfig({ ...raw, activation: a }), undefined, JSON.stringify(a));
    }
    // 要求時起動では、主体の無い socket を通さない
    const anon = { ...raw, sockets: [{ path: raw.sockets[0].path, mode: '600' }] };
    assert.equal(normalizeConfig(anon).sockets[0].principal, null);
    assert.throws(() => normalizeConfig({ ...anon, activation: { mode: 'launchd', idleGraceSeconds: 30 } }));
  } finally {
    rmTmp(dir);
  }

  assert.equal(parseActivation(undefined), null);
  assert.equal(parseActivation(''), null);
  assert.deepEqual([...parseActivation('3:/a/x.sock\n4:/a/y.sock')], [['/a/x.sock', 3], ['/a/y.sock', 4]]);
  for (const v of ['2:/a/x.sock', '3:a/x.sock', '3:/a\n3:/b', '3:/a\n4:/a', '3:/a\n', 'x', '-1:/a']) assert.throws(() => parseActivation(v), undefined, JSON.stringify(v));

  const act = { mode: 'launchd', idleGraceSeconds: 30 };
  assert.equal(parseGrace(undefined, null), null);
  assert.throws(() => parseGrace('500', null)); // 常駐では指定できない
  assert.equal(parseGrace(undefined, act), 30000);
  assert.equal(parseGrace('500', act), 500);
  for (const v of ['99', '3600001', '1e3', '-5', 'abc']) assert.throws(() => parseGrace(v, act), undefined, v);

  const quiet = { busy: false, requests: 0, inflight: 0, leaseUntil: null };
  assert.equal(isBusy(quiet), false);
  for (const over of [{ busy: true }, { requests: 1 }, { inflight: 1 }, { leaseUntil: '2026-01-01T00:00:00Z' }]) assert.equal(isBusy({ ...quiet, ...over }), true, JSON.stringify(over));
});

test('同時の要求でも起動は 1 回で、すべてに応答する', { skip: SKIP }, async () => {
  await withHolder({ graceMs: 400 }, async ({ cfg, h }) => {
    assert.equal(h.runs(), 0);
    assert.equal(fs.existsSync(path.join(cfg.dataDir, 'ledger.sqlite')), false);
    const rs = await Promise.all(Array.from({ length: 12 }, () => status(cfg.socketPaths.a)));
    for (const r of rs) assert.equal(r.reply?.error_code, 'job-not-found', `${JSON.stringify(r)}\n${h.stderr()}`);
    assert.equal(h.runs(), 1);
    assert.match(h.stderr(), /release-service: 版 \S+/);
    assert.match(h.stderr(), /起動した（要求時起動）/);
    const ex = await h.waitExit(1);
    assert.equal(ex.code, 0);
    assert.match(h.stderr(), /止める（idle）/);
    assert.equal(fs.lstatSync(cfg.socketPaths.a).isSocket(), true); // 終わっても socket は起動元が持ったまま
  });
});

test('終了と要求が競合しても取りこぼさない（終了の境目・終了の直後の要求に、次の起動が応える）', { skip: SKIP }, async () => {
  await withHolder({ graceMs: 300 }, async ({ cfg, h }) => {
    const bad = [];
    const check = (label, r) => {
      if (r.reply?.error_code !== 'job-not-found') bad.push(`${label}: ${JSON.stringify(r)}`);
    };
    let total = 0;
    // 猶予 300ms、判定の間隔 75ms。終了は静かになってから 375〜450ms 付近（猶予に判定の間隔 1 つ分を足して待つ）なので、その前後へ要求を当てる。
    for (let i = 0; i < 8; i++) {
      check(`起点 ${i}`, await status(cfg.socketPaths.a));
      await sleep(250 + i * 25);
      const rs = await Promise.all([status(cfg.socketPaths.a), sleep(10).then(() => status(cfg.socketPaths.a)), sleep(20).then(() => status(cfg.socketPaths.a))]);
      rs.forEach((r, k) => check(`境目 ${i}-${k}`, r));
      total += 4;
    }
    // 終了を見た直後の要求
    for (let i = 0; i < 4; i++) {
      const n = h.runs();
      await h.waitExit(n);
      check(`直後 ${i}`, await status(cfg.socketPaths.a));
      total += 1;
    }
    assert.deepEqual(bad, [], `${bad.length}/${total} 件が応答なし・誤り\n${h.stderr()}`);
    await h.waitExit(h.runs());
    assert.ok(h.runs() >= 5, `起動 ${h.runs()} 回`);
    assert.equal(h.exits().length, h.runs());
    assert.deepEqual(h.exits().filter((e) => e.code !== 0), [], h.stderr()); // 競合しても異常終了しない
    assert.equal(h.currentPid(), null);
  });
});

test('受け渡しの期限内は終わらず、転送の完了後に終わる。台帳は次の起動へ引き継ぐ', { skip: SKIP }, async () => {
  await withHolder({ graceMs: 300, config: { ttlSeconds: 3, idleGraceSeconds: 1 } }, async ({ cfg, h }) => {
    const sock = cfg.socketPaths.a;
    // (1) 未消費の受付: 期限までは猶予を過ぎても終わらない
    const lost = crypto.randomBytes(64);
    const t0 = Date.now();
    const p0 = await fx.ask(sock, 'prepare-upload', { project: 'demo', version: '1.0.0', kind: 'cli-archive', bytes: lost.length, sha256: sha(lost) });
    assert.equal(p0.reply?.ok, true, `${JSON.stringify(p0)}\n${h.stderr()}`);
    const e1 = await h.waitExit(1, 15000);
    assert.equal(e1.code, 0);
    const lease0 = Date.parse(p0.reply.expires_at);
    assert.ok(Number.isFinite(lease0) && lease0 - t0 > 1000, `期限が読めない（${p0.reply.expires_at}）`);
    assert.ok(e1.at - lease0 >= 300, `期限と猶予の前に終わった（期限から ${e1.at - lease0}ms）`);

    // (2) 再要求で起動し、猶予より長い転送の間は終わらない
    const body = crypto.randomBytes(4000);
    const p1 = await fx.ask(sock, 'prepare-upload', { project: 'demo', version: '1.0.1', kind: 'cli-archive', bytes: body.length, sha256: sha(body) });
    assert.equal(p1.reply?.ok, true, `${JSON.stringify(p1)}\n${h.stderr()}`);
    assert.equal(h.runs(), 2);
    assert.equal(await fx.put(cfg.port, p1.reply.upload.url, body, { chunkBytes: 500, delayMs: 150 }), 201); // 約 1.2 秒
    assert.equal(h.runs(), 2);
    assert.equal(h.exits().length, 1, '転送の途中で終わった');
    // (3) 転送が済めば終わる（期限を待たない）
    const tDone = Date.now();
    const e2 = await h.waitExit(2, 15000);
    assert.equal(e2.code, 0);
    assert.ok(e2.at - tDone < 2000, `確定の後も残った（${e2.at - tDone}ms）`);

    // (4) 台帳は前の起動の物をそのまま持つ
    const before = fx.readLedger(cfg.dataDir);
    assert.deepEqual(before.uploads.map((u) => u.id).sort(), [p0.reply.upload_id, p1.reply.upload_id].sort());
    assert.equal(before.uploads.find((u) => u.id === p1.reply.upload_id).state, 'finalized');
    const r = await status(sock);
    assert.equal(r.reply?.error_code, 'job-not-found');
    assert.equal(h.runs(), 3);
    // 確定済みの受付は、次の起動でも submit の入力として通る（種類の違う誤りへ進む = 受付が見えている）
    const other = await fx.ask(sock, 'submit', { project: 'demo', version: '9.9.9', mode: 'verify', upload_id: p1.reply.upload_id });
    assert.equal(other.reply?.error_code, 'upload-mismatch', JSON.stringify(other));
    await h.waitExit(3);
    const after = fx.readLedger(cfg.dataDir);
    const keep = (rows) => rows.map((a) => JSON.stringify(a));
    assert.deepEqual(keep(after.audit).slice(0, before.audit.length), keep(before.audit)); // 監査は足すだけ
    assert.equal(after.uploads.find((u) => u.id === p1.reply.upload_id).state, 'finalized');
  });
});

test('受け渡しの期限が切れた後も、転送の途中（inflight）だけを理由に終わらない', { skip: SKIP }, async () => {
  await withHolder({ graceMs: 300, config: { ttlSeconds: 2, idleGraceSeconds: 1 } }, async ({ cfg, h }) => {
    const body = crypto.randomBytes(4000);
    const p = await fx.ask(cfg.socketPaths.a, 'prepare-upload', { project: 'demo', version: '1.0.0', kind: 'cli-archive', bytes: body.length, sha256: sha(body) });
    assert.equal(p.reply?.ok, true, `${JSON.stringify(p)}\n${h.stderr()}`);
    const lease = Date.parse(p.reply.expires_at);
    // 16 回に分けて約 4.8 秒。期限（2 秒以内）が切れた後は lease が無く、残る理由は進行中の転送だけになる。
    const st = await fx.put(cfg.port, p.reply.upload.url, body, { chunkBytes: 250, delayMs: 300 });
    const tEnd = Date.now();
    assert.notEqual(st, 0, `転送の途中で接続が切れた\n${h.stderr()}`);
    assert.ok(tEnd - lease >= 1500, `転送が期限を十分に越えていない（${tEnd - lease}ms、status ${st}）`);
    assert.equal(h.runs(), 1);
    assert.equal(h.exits().length, 0, `期限切れの後、転送の途中で終わった（status ${st}）`);
    const e = await h.waitExit(1, 15000);
    assert.equal(e.code, 0);
  });
});

test('判定の間に始まって終わる HTTP も猶予を測り直す（短い要求が続く間は終わらない）', { skip: SKIP }, async () => {
  await withHolder({ graceMs: 300 }, async ({ cfg, h }) => {
    // 台帳に何も作らない要求で起動だけさせる（job・lease は無い）。
    await fx.ask(cfg.socketPaths.a, 'status', { job_id: 'job_00000000000000000000000000' });
    assert.equal(h.runs(), 1);
    const t0 = Date.now();
    let n = 0;
    // 猶予（300ms + 判定の間隔 75ms）より短い間隔で、すぐ終わる HTTP（無い path）だけを送り続ける。
    while (Date.now() - t0 < 1800) {
      try {
        await fx.get(cfg.port, 'https://upload.example.invalid/nope');
      } catch {
        // 応答の形は問わない
      }
      n++;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(n >= 5, 'HTTP を ' + n + ' 回しか送れていない');
    assert.equal(h.exits().length, 0, '短い HTTP が続いている間に終わった（' + n + ' 回）');
    assert.equal(h.runs(), 1);
    const e = await h.waitExit(1, 15000);
    assert.equal(e.code, 0);
  });
});

test('ジョブの処理中は終わらず、完了後に終わる。結果は次の起動で読める', { skip: SKIP || (process.platform !== 'darwin' ? '署名は macOS だけ' : false) }, async () => {
  await withHolder({ graceMs: 300 }, async ({ dir, cfg, h }) => {
    const sock = cfg.socketPaths.a;
    const body = await fx.syntheticCli(dir);
    const p = await fx.ask(sock, 'prepare-upload', { project: 'demo', version: '1.0.0', kind: 'cli-archive', bytes: body.length, sha256: sha(body) });
    assert.equal(p.reply?.ok, true, `${JSON.stringify(p)}\n${h.stderr()}`);
    assert.equal(await fx.put(cfg.port, p.reply.upload.url, body), 201);
    const s = await fx.ask(sock, 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: p.reply.upload_id });
    assert.equal(s.reply?.ok, true, `${JSON.stringify(s)}\n${h.stderr()}`);
    // 要求を送らずに待つ（問い合わせで生かさない）。処理中に終われば、次の起動まで進まない。
    const e1 = await h.waitExit(1, 60000);
    assert.equal(e1.code, 0, h.stderr());
    const led = fx.readLedger(cfg.dataDir);
    assert.equal(led.jobs.length, 1);
    assert.equal(led.jobs[0].state, 'succeeded', `${JSON.stringify(led.jobs[0])}\n${h.stderr()}`);
    assert.equal(led.audit.some((a) => a.op === 'job-recovered'), false, '処理の途中で止まって、やり直している');
    assert.equal(h.runs(), 1);
    const st = await fx.ask(sock, 'status', { job_id: s.reply.job_id });
    assert.equal(st.reply?.state, 'succeeded', JSON.stringify(st));
    assert.equal(h.runs(), 2);
    // 同じ入力の出し直しは、同じジョブを返す
    const again = await fx.ask(sock, 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: p.reply.upload_id });
    assert.equal(again.reply?.job_id, s.reply.job_id);
    assert.equal(again.reply?.deduplicated, true);
  });
});

test('拒否: 権限・形の誤りは起動しても通らず、主体は socket で決まる', { skip: SKIP }, async () => {
  const sockets = [{ name: 'a', principal: 'alice' }, { name: 'b', principal: 'bob' }];
  await withHolder({ graceMs: 300, config: { sockets, idleGraceSeconds: 1 } }, async ({ cfg, h }) => {
    const body = Buffer.from('synthetic');
    const args = { project: 'demo', version: '1.0.0', kind: 'cli-archive', bytes: body.length, sha256: sha(body) };
    assert.equal((await fx.ask(cfg.socketPaths.b, 'prepare-upload', args)).reply?.error_code, 'forbidden'); // bob に権限は無い
    assert.equal((await fx.ask(cfg.socketPaths.b, 'prepare-upload', { ...args, principal: 'alice' })).reply?.error_code, 'forbidden'); // 引数では主体を変えられない
    assert.equal((await fx.ask(cfg.socketPaths.a, 'prepare-upload', { ...args, project: 'nope' })).reply?.error_code, 'project-unknown');
    assert.equal((await fx.ask(cfg.socketPaths.a, 'status', { job_id: 'x' })).reply?.error_code, 'invalid-request');
    const ok = await fx.ask(cfg.socketPaths.a, 'prepare-upload', args);
    assert.equal(ok.reply?.ok, true, JSON.stringify(ok));
    // alice の受付を bob は使えない
    assert.equal((await fx.ask(cfg.socketPaths.b, 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: ok.reply.upload_id })).reply?.error_code, 'forbidden');
    assert.equal(h.runs(), 1);
    const led = fx.readLedger(cfg.dataDir);
    assert.equal(led.uploads.length, 1);
    assert.equal(led.uploads[0].principal, 'alice');
    assert.equal(led.jobs.length, 0);
  });
});

test('拒否: 管理設定に activation が無ければ、要求時起動を受けず service-unavailable を返す', { skip: SKIP }, async () => {
  const dir = makeTmp('rsw-');
  let h;
  try {
    const cfg = await fx.makeWorkerConfig(dir); // activation なし
    h = await fx.startHolder({ holder: HOLDER, configPath: cfg.configPath, socketPaths: cfg.socketPaths, graceMs: 300 });
    const r = await status(cfg.socketPaths.a);
    assert.equal(r.reply?.error_code, 'service-unavailable', `${JSON.stringify(r)}\n${h.stderr()}`);
    const ex = await h.waitExit(1);
    assert.equal(ex.code, 4);
    assert.match(h.stderr(), /管理設定に activation が無い/);
    assert.equal(fs.existsSync(cfg.dataDir), false); // 台帳に触れない
  } finally {
    if (h) await h.stop();
    rmTmp(dir);
  }
});

test('拒否: 起動元を通さない起動・常駐での猶予の指定は、socket を作らずに終了 4', { skip: SKIP }, async () => {
  const dir = makeTmp('rsw-');
  try {
    const cfg = await fx.makeWorkerConfig(dir, { idleGraceSeconds: 1 });
    const d1 = await fx.spawnWorkerDirect({ configPath: cfg.configPath }).done;
    assert.equal(d1.code, 4, d1.stderr);
    assert.match(d1.stderr, /起動元から socket を受け取っていない/);
    assert.equal(fs.existsSync(cfg.socketPaths.a), false);
    assert.equal(fs.existsSync(cfg.dataDir), false);

    const dir2 = path.join(dir, 'resident');
    fs.mkdirSync(dir2);
    const cfg2 = await fx.makeWorkerConfig(dir2);
    const d2 = await fx.spawnWorkerDirect({ configPath: cfg2.configPath, env: { RELEASE_SERVICE_IDLE_GRACE_MS: '500' } }).done;
    assert.equal(d2.code, 4, d2.stderr);
    assert.match(d2.stderr, /要求時起動の時だけ/);
    assert.equal(fs.existsSync(cfg2.socketPaths.a), false);
  } finally {
    rmTmp(dir);
  }
});

test('拒否: 同じ台帳での二重起動は、動いている worker と台帳に触れずに終了 4', { skip: SKIP }, async () => {
  const dir = makeTmp('rsw-');
  const dir2 = makeTmp('rsw-');
  let h1;
  let h2;
  try {
    const cfg = await fx.makeWorkerConfig(dir, { idleGraceSeconds: 60 });
    h1 = await fx.startHolder({ holder: HOLDER, configPath: cfg.configPath, socketPaths: cfg.socketPaths, graceMs: 60000 });
    const body = Buffer.from('synthetic-keep');
    const p = await fx.ask(cfg.socketPaths.a, 'prepare-upload', { project: 'demo', version: '1.0.0', kind: 'cli-archive', bytes: body.length, sha256: sha(body) });
    assert.equal(p.reply?.ok, true, `${JSON.stringify(p)}\n${h1.stderr()}`);
    const pid = h1.currentPid();
    const before = fx.readLedger(cfg.dataDir);

    // 別の socket・同じ dataDir の 2 つ目
    const cfg2 = await fx.makeWorkerConfig(dir2, { idleGraceSeconds: 60, extra: { dataDir: cfg.dataDir } });
    h2 = await fx.startHolder({ holder: HOLDER, configPath: cfg2.configPath, socketPaths: cfg2.socketPaths, graceMs: 60000 });
    const r2 = await status(cfg2.socketPaths.a, { timeoutMs: 1500 });
    assert.equal(r2.reply, undefined, JSON.stringify(r2)); // 動いている worker の代わりに答えない
    const ex = await h2.waitExit(1);
    assert.equal(ex.code, 4);
    assert.match(h2.stderr(), /ほかの worker が同じ台帳で動いている/);
    await h2.stop();
    h2 = null;

    // 1 つ目は動いたままで、台帳も受付もそのまま
    assert.equal(h1.currentPid(), pid);
    assert.equal(await fx.put(cfg.port, p.reply.upload.url, body), 201);
    const after = fx.readLedger(cfg.dataDir);
    assert.deepEqual(after.audit.slice(0, before.audit.length), before.audit);
    assert.equal(after.uploads.length, 1);
    assert.equal(after.uploads[0].state, 'finalized');
    assert.equal(after.audit.some((a) => a.op === 'job-recovered'), false);
    assert.equal(h1.runs(), 1);
  } finally {
    if (h2) await h2.stop();
    if (h1) await h1.stop();
    rmTmp(dir);
    rmTmp(dir2);
  }
});

test('拒否: 起動元の一覧が不正でも、受け取った socket の要求へ service-unavailable を返して終了 4', { skip: SKIP }, async () => {
  const { spawn } = require('node:child_process');
  const nodeFs = require('node:fs');
  const nodePath = require('node:path');
  const dir = makeTmp('rsw-');
  let holder = null;
  try {
    const cfg = await fx.makeWorkerConfig(dir, { idleGraceSeconds: 60 });
    const main = nodePath.join(__dirname, '..', 'service', 'src', 'main.ts');
    // 起動元の代役が置いた一覧に、読めない 1 行を足してから worker に入れ替わる。
    const script = 'RELEASE_SERVICE_LISTEN_FDS="$RELEASE_SERVICE_LISTEN_FDS\nbroken" exec "$0" "$1"';
    holder = spawn(HOLDER, ['600', cfg.socketPaths.a, '--', '/bin/sh', '-c', script, process.execPath, main], {
      env: { PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${nodePath.dirname(process.execPath)}`, HOME: dir, LANG: 'C', RELEASE_SERVICE_CONFIG: cfg.configPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    holder.stdin.on('error', () => {});
    holder.stdout.setEncoding('utf8');
    holder.stdout.on('data', (d) => (out += d));
    holder.stderr.setEncoding('utf8');
    holder.stderr.on('data', (d) => (err += d));
    const closed = new Promise((r) => holder.on('close', r));
    const until = async (re) => {
      const end = Date.now() + 15000;
      while (!re.test(out)) {
        if (Date.now() > end) throw new Error(`待ち切れ: ${re}\n${out}\n${err}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await until(/^ready$/m);
    const r = await status(cfg.socketPaths.a, { timeoutMs: 10000 });
    assert.equal(r.reply?.error_code, 'service-unavailable', `${JSON.stringify(r)}\n${out}\n${err}`);
    await until(/^exit 1 4$/m);
    assert.match(err, /起動元が渡した socket の一覧が不正/);
    assert.equal(nodeFs.existsSync(nodePath.join(cfg.dataDir, 'ledger.sqlite')), false); // 台帳には触れていない
    holder.stdin.end();
    await closed;
    holder = null;
  } finally {
    if (holder) holder.kill('SIGKILL');
    rmTmp(dir);
  }
});
