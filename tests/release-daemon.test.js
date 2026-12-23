'use strict';
// 常駐サービス（service/）: 受付（R2）とジョブ台帳（R3）。工程の実行系は偽物を登録する（実物の署名は R4）。

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');

const { ROOT, makeTmp, rmTmp, cleanEnv } = require('./helpers/env');
const { start } = require('../service/src/app.ts');
const { normalizeConfig } = require('../service/src/config.ts');
const { StageError } = require('../service/src/runner.ts');

const CLI = path.join(ROOT, 'tools', 'release', 'dist', 'cli.mjs');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ALL = ['upload', 'verify', 'publish'];

function makeConfig(dir, over = {}) {
  return normalizeConfig({
    dataDir: path.join(dir, 'data'),
    sockets: [
      { path: path.join(dir, 'a.sock'), principal: 'alice' },
      { path: path.join(dir, 'n.sock'), principal: null },
    ],
    upload: { listen: { host: '127.0.0.1', port: 0 }, publicBase: 'https://upload.example.invalid', ttlSeconds: 600 },
    projects: {
      demo: { kinds: ['app-archive', 'cli-archive'], maxBytes: 1 << 20, signing: { method: 'adhoc' }, grants: { alice: ALL, bob: ['upload', 'verify'] }, distribution: { channel: 'verification', visibility: 'public', returnUrls: true } },
      hidden: { kinds: ['cli-archive'], maxBytes: 1 << 20, signing: { method: 'adhoc' }, grants: { alice: ALL }, distribution: { channel: 'verification', visibility: 'private' } },
    },
    ...over,
  });
}

/** 偽の実行系。log に「mode:工程」を積む。 */
function fakes(log, over = {}) {
  const mk = (stage, fn) => async (ctx) => {
    log.push(`${ctx.job.mode}:${stage}`);
    return fn ? fn(ctx) : undefined;
  };
  return {
    signing: mk('signing', () => ({ signing: { method: 'adhoc', verified: false } })),
    verifying: mk('verifying', (ctx) => ({ signing: { verified: true }, artifacts: [{ name: 'out.zip', sha256: ctx.input.sha256, bytes: ctx.input.bytes }] })),
    publishing: mk('publishing', () => ({ distribution: { reconciled: { release: 'present', assets: 'match' }, urls: ['https://dist.example.invalid/out.zip'], ref: 'ref_1' } })),
    published: mk('published', () => ({ distribution: { reconciled: { cask: 'match' } } })),
    ...over,
  };
}

async function withSvc(fn, { executors, over, clock } = {}) {
  const dir = makeTmp('rsv-');
  const config = makeConfig(dir, over);
  const svc = await start(config, { executors, now: clock ? () => new Date(clock.t) : undefined });
  try {
    return await fn(svc, { dir, config });
  } finally {
    await svc.close();
    rmTmp(dir);
  }
}

const call = (svc, who, op, args) => svc.core.handle(who, { v: 1, op, args });

function put(port, url, body, { chunked = false } = {}) {
  return new Promise((resolve) => {
    const headers = { 'Content-Type': 'application/octet-stream' };
    if (chunked) headers['Transfer-Encoding'] = 'chunked';
    else headers['Content-Length'] = body.length;
    const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: new URL(url).pathname, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.code }));
    req.on('close', () => resolve({ status: 0 }));
    req.end(body);
  });
}

function prepare(svc, who, body, args = {}) {
  return call(svc, who, 'prepare-upload', { project: 'demo', version: '1.0.0', kind: 'app-archive', bytes: body.length, sha256: sha(body), ...args });
}

async function upload(svc, who, body, args = {}) {
  const r = prepare(svc, who, body, args);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((await put(svc.uploadPort, r.upload.url, body)).status, 201);
  return r.upload_id;
}

async function until(cond) {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('待っても条件が成り立たない');
}

test('受付: 送った物を確定して読み取り専用で保管し、verify のジョブが工程を順に通る', async () => {
  const log = [];
  await withSvc(async (svc) => {
    const body = Buffer.from('synthetic-archive-1');
    const r = prepare(svc, 'alice', body);
    assert.equal(r.ok, true);
    assert.match(r.upload_id, /^upl_[0-9A-Z]{12}$/);
    assert.match(r.expires_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(r.upload.method, 'PUT');
    assert.ok(r.upload.url.startsWith('https://upload.example.invalid/u/'));
    // 確定の前は実行できない
    assert.equal(call(svc, 'alice', 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: r.upload_id }).error_code, 'upload-incomplete');
    assert.equal((await put(svc.uploadPort, r.upload.url, body)).status, 201);
    const kept = svc.store.getUpload(r.upload_id);
    assert.equal(kept.state, 'finalized');
    assert.equal(fs.statSync(kept.path).mode & 0o777, 0o400);
    assert.deepEqual(fs.readFileSync(kept.path), body);
    // 書けるのは 1 回だけ。読み出しの口は無い
    assert.equal((await put(svc.uploadPort, r.upload.url, body)).status, 409);
    const get = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: svc.uploadPort, path: new URL(r.upload.url).pathname }, (res) => (res.resume(), resolve(res.statusCode))));
    assert.equal(get, 405);

    const s = call(svc, 'alice', 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: r.upload_id });
    assert.deepEqual({ ok: s.ok, state: s.state, deduplicated: s.deduplicated }, { ok: true, state: 'queued', deduplicated: false });
    assert.match(s.job_id, /^job_[0-9A-Z]{12}$/);
    await svc.runner.idle();
    const st = call(svc, 'alice', 'status', { job_id: s.job_id });
    assert.equal(st.state, 'succeeded');
    assert.deepEqual(st.input, { kind: 'app-archive', sha256: sha(body), bytes: body.length });
    assert.deepEqual(st.signing, { method: 'adhoc', verified: true });
    assert.deepEqual(st.artifacts, [{ name: 'out.zip', sha256: sha(body), bytes: body.length }]);
    assert.equal(st.distribution, undefined); // verify は外へ出さない
    assert.deepEqual(log, ['verify:signing', 'verify:verifying']);
    // token の生の値は台帳にも監査にも無い
    const token = new URL(r.upload.url).pathname.slice(3);
    assert.equal(JSON.stringify([svc.store.getUpload(r.upload_id), svc.store.auditRows()]).includes(token), false);
  }, { executors: fakes(log) });
});

test('受付: 改変・過大・期限切れ・別の主体・権限なし・種類の違い・上限超過・HTTPS なしを拒否する', async () => {
  const clock = { t: Date.parse('2026-12-22T00:00:00Z') };
  await withSvc(async (svc) => {
    const body = Buffer.from('synthetic-archive-2');
    const sub = (who, id, extra = {}) => call(svc, who, 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: id, ...extra });

    // 改変（同じ大きさで中身が違う）
    const a = prepare(svc, 'alice', body);
    assert.equal((await put(svc.uploadPort, a.upload.url, Buffer.from('synthetic-archive-X'))).status, 422);
    assert.equal(sub('alice', a.upload_id).error_code, 'upload-not-found');
    assert.equal(svc.store.getUpload(a.upload_id).state, 'rejected');
    // 過大（宣言より長い。大きさを名乗る場合と、名乗らずに流す場合）
    const big = Buffer.concat([body, Buffer.alloc(4096)]);
    const b = prepare(svc, 'alice', body);
    assert.equal((await put(svc.uploadPort, b.upload.url, big)).status, 413);
    assert.equal(sub('alice', b.upload_id).error_code, 'upload-not-found');
    const c = prepare(svc, 'alice', body);
    await put(svc.uploadPort, c.upload.url, big, { chunked: true });
    await until(() => svc.store.getUpload(c.upload_id).state === 'rejected');
    assert.equal(svc.store.getUpload(c.upload_id).path, null); // 拒否した物は保管しない
    // 期限切れ
    const d = prepare(svc, 'alice', body);
    clock.t += 601_000;
    assert.equal(sub('alice', d.upload_id).error_code, 'upload-not-found');
    assert.equal((await put(svc.uploadPort, d.upload.url, body)).status, 410);
    // 別の主体の受付は使えない。製品・版の違う submit も通らない
    const mine = await upload(svc, 'alice', body);
    assert.equal(sub('bob', mine).error_code, 'upload-not-found');
    assert.equal(sub('alice', mine, { version: '9.9.9' }).error_code, 'upload-mismatch');
    assert.equal(sub('alice', mine, { project: 'hidden' }).error_code, 'upload-mismatch');
    // 権限・登録
    assert.equal(prepare(svc, 'carol', body).error_code, 'forbidden');
    assert.equal(prepare(svc, 'alice', body, { project: 'nothing' }).error_code, 'project-unknown');
    assert.equal(prepare(svc, 'alice', body, { kind: 'source-archive' }).error_code, 'kind-not-allowed');
    assert.equal(prepare(svc, 'alice', body, { bytes: (1 << 20) + 1 }).error_code, 'upload-too-large');
    assert.equal(prepare(svc, null, body).error_code, 'principal-unknown');
    assert.equal(prepare(svc, 'alice', body, { sha256: 'zz' }).error_code, 'invalid-request');
    assert.equal(call(svc, 'alice', 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', commit: 'b'.repeat(40) }).error_code, 'commit-not-allowed');
    // 受信の途中の残りが無い
    assert.deepEqual(fs.readdirSync(path.join(path.dirname(path.dirname(svc.store.getUpload(mine).path)), '..', 'incoming')), []);
  }, { clock });
  await withSvc(async (svc) => {
    assert.equal(prepare(svc, 'alice', Buffer.from('x')).error_code, 'upload-endpoint-unavailable');
  }, { over: { upload: { publicBase: 'http://upload.example.invalid' } } });
});

test('ジョブ: 同じ入力は重複させず、同じ版の別の入力は拒否し、publish は verify の合格と権限を要る', async () => {
  const log = [];
  await withSvc(async (svc) => {
    const body = Buffer.from('synthetic-archive-3');
    const id = await upload(svc, 'alice', body);
    const args = { project: 'demo', version: '1.0.0', upload_id: id };
    assert.equal(call(svc, 'alice', 'submit', { ...args, mode: 'publish' }).error_code, 'verify-required');
    const v1 = call(svc, 'alice', 'submit', { ...args, mode: 'verify' });
    const v2 = call(svc, 'alice', 'submit', { ...args, mode: 'verify' });
    assert.deepEqual([v2.job_id, v2.deduplicated], [v1.job_id, true]);
    assert.equal(call(svc, 'alice', 'submit', { ...args, mode: 'publish' }).error_code, 'verify-required'); // まだ合格していない
    await svc.runner.idle();
    assert.equal(call(svc, 'alice', 'submit', { ...args, mode: 'verify' }).state, 'succeeded');

    // 同じ版で中身の違う物
    const other = await upload(svc, 'alice', Buffer.from('synthetic-archive-3b'));
    assert.equal(call(svc, 'alice', 'submit', { ...args, upload_id: other, mode: 'verify' }).error_code, 'version-input-conflict');
    // 同じ中身をもう一度送っても、同じジョブへ寄る
    const again = await upload(svc, 'alice', body);
    assert.equal(call(svc, 'alice', 'submit', { ...args, upload_id: again, mode: 'verify' }).job_id, v1.job_id);

    // 権限: bob は publish を持たない。主体の無い socket は何も出来ない。ほかの主体のジョブは見えない
    const bobs = await upload(svc, 'bob', body);
    assert.equal(call(svc, 'bob', 'submit', { ...args, upload_id: bobs, mode: 'publish' }).error_code, 'forbidden');
    assert.equal(call(svc, null, 'submit', { ...args, mode: 'publish' }).error_code, 'principal-unknown');
    assert.deepEqual(call(svc, 'bob', 'status', { job_id: v1.job_id }), call(svc, 'bob', 'status', { job_id: 'job_000000000000' }));
    assert.equal(call(svc, 'bob', 'status', { job_id: v1.job_id }).error_code, 'job-not-found');

    const p = call(svc, 'alice', 'submit', { ...args, mode: 'publish' });
    assert.equal(p.ok, true, JSON.stringify(p));
    await svc.runner.idle();
    const st = call(svc, 'alice', 'status', { job_id: p.job_id });
    assert.equal(st.state, 'succeeded');
    assert.deepEqual(st.distribution, { channel: 'verification', visibility: 'public', reconciled: { release: 'present', assets: 'match', cask: 'match' }, urls: ['https://dist.example.invalid/out.zip'] });
    assert.equal(log.filter((x) => x === 'publish:publishing').length, 1);
    // 済んだ publish の再呼び出しは、もう一度公開しない
    const p2 = call(svc, 'alice', 'submit', { ...args, mode: 'publish' });
    await svc.runner.idle();
    assert.deepEqual([p2.job_id, p2.state, p2.deduplicated], [p.job_id, 'succeeded', true]);
    assert.equal(log.filter((x) => x === 'publish:publishing').length, 1);
  }, { executors: fakes(log) });
});

test('ジョブ: 非公開の製品は URL を返さず、参照 ID だけを返す', async () => {
  await withSvc(async (svc) => {
    const body = Buffer.from('synthetic-archive-4');
    const args = { project: 'hidden', version: '0.1.0' };
    const id = await upload(svc, 'alice', body, { ...args, kind: 'cli-archive' });
    call(svc, 'alice', 'submit', { ...args, mode: 'verify', upload_id: id });
    await svc.runner.idle();
    const p = call(svc, 'alice', 'submit', { ...args, mode: 'publish', upload_id: id });
    await svc.runner.idle();
    const st = call(svc, 'alice', 'status', { job_id: p.job_id });
    assert.equal(st.state, 'succeeded');
    assert.deepEqual(st.distribution.urls, []);
    assert.equal(st.distribution.ref, 'ref_1');
    assert.equal(st.distribution.visibility, 'private');
    assert.equal(JSON.stringify(st).includes('dist.example.invalid'), false);
  }, { executors: fakes([]) });
});

test('ジョブ: 失敗は工程と blocker を残し、再呼び出しで済んでいない工程だけを続ける。Cask が済むまで成功にしない', async () => {
  const log = [];
  let signFails = 1;
  let caskFails = 1;
  const executors = fakes(log, {
    signing: async (ctx) => {
      log.push(`${ctx.job.mode}:signing`);
      if (signFails-- > 0) throw new Error('codesign が失敗 ' + ['', 'Users', 'someone'].join('/') + '/Library/Keychains/login.keychain-db https://internal.example.invalid/x\n2 行目');
      return { signing: { method: 'adhoc', verified: false } };
    },
    published: async (ctx) => {
      log.push(`${ctx.job.mode}:published`);
      if (caskFails-- > 0) throw new StageError('cask-update-failed', 'Cask の反映が失敗', { step: 'cask' });
      return { distribution: { reconciled: { cask: 'match' } } };
    },
  });
  await withSvc(async (svc) => {
    const body = Buffer.from('synthetic-archive-5');
    const args = { project: 'demo', version: '2.0.0', upload_id: await upload(svc, 'alice', body, { version: '2.0.0' }) };
    const v = call(svc, 'alice', 'submit', { ...args, mode: 'verify' });
    await svc.runner.idle();
    let st = call(svc, 'alice', 'status', { job_id: v.job_id });
    assert.deepEqual([st.state, st.stage, st.error_code], ['failed', 'signing', 'signing-failed']);
    assert.deepEqual(st.blocker, { stage: 'signing', step: null, resumable: true });
    assert.equal(st.error, 'codesign が失敗 <keychain> <url>'.replace('<keychain>', '<keychain>'));
    // 失敗の間は publish を受けない
    assert.equal(call(svc, 'alice', 'submit', { ...args, mode: 'publish' }).error_code, 'verify-required');
    const again = call(svc, 'alice', 'submit', { ...args, mode: 'verify' });
    assert.deepEqual([again.job_id, again.state, again.deduplicated], [v.job_id, 'queued', true]);
    await svc.runner.idle();
    assert.equal(call(svc, 'alice', 'status', { job_id: v.job_id }).state, 'succeeded');
    assert.deepEqual(log, ['verify:signing', 'verify:signing', 'verify:verifying']);

    log.length = 0;
    const p = call(svc, 'alice', 'submit', { ...args, mode: 'publish' });
    await svc.runner.idle();
    st = call(svc, 'alice', 'status', { job_id: p.job_id });
    assert.deepEqual([st.state, st.stage, st.error_code], ['failed', 'published', 'cask-update-failed']);
    assert.deepEqual(st.blocker, { stage: 'published', step: 'cask', resumable: true });
    assert.equal(st.signing.verified, true); // 署名は通っているが、成功ではない
    assert.deepEqual(st.distribution.reconciled, { release: 'present', assets: 'match' });
    call(svc, 'alice', 'submit', { ...args, mode: 'publish' });
    await svc.runner.idle();
    st = call(svc, 'alice', 'status', { job_id: p.job_id });
    assert.equal(st.state, 'succeeded');
    assert.equal(st.distribution.reconciled.cask, 'match');
    // 配置（publishing）は 1 回だけ。続きは Cask の工程から
    assert.deepEqual(log, ['publish:signing', 'publish:verifying', 'publish:publishing', 'publish:published', 'publish:published']);
  }, { executors });
});

test('ジョブ: 実行系の登録が無い工程は通さず、署名の鍵なしとして止まる（ほかの方式へ落とさない）', async () => {
  await withSvc(async (svc) => {
    const body = Buffer.from('synthetic-archive-6');
    const id = await upload(svc, 'alice', body);
    const v = call(svc, 'alice', 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: id });
    await svc.runner.idle();
    const st = call(svc, 'alice', 'status', { job_id: v.job_id });
    assert.deepEqual([st.state, st.stage, st.error_code], ['failed', 'signing', 'signing-key-unavailable']);
    assert.equal(st.signing, undefined);
  });
});

test('ジョブ: 保管した入力が変わっていたら、検査の工程で止める', async () => {
  await withSvc(async (svc) => {
    const body = Buffer.from('synthetic-archive-7');
    const id = await upload(svc, 'alice', body);
    const kept = svc.store.getUpload(id).path;
    fs.chmodSync(kept, 0o600);
    fs.writeFileSync(kept, 'synthetic-archive-!');
    const v = call(svc, 'alice', 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: id });
    await svc.runner.idle();
    const st = call(svc, 'alice', 'status', { job_id: v.job_id });
    assert.deepEqual([st.state, st.stage, st.error_code, st.blocker.resumable], ['failed', 'validating', 'archive-invalid', false]);
  }, { executors: fakes([]) });
});

test('ジョブ: 配布の直後にサービスが止まっても、再起動で配布先を照合して続け、二重に公開しない', async () => {
  const dir = makeTmp('rsv-');
  const log = [];
  const placed = []; // 偽の配布先に置いた回数
  const publishing = (hang) => async (ctx) => {
    log.push('publishing');
    if (ctx.job.distribution?.reconciled?.release !== 'present') {
      placed.push(ctx.job.version);
      ctx.save({ distribution: { reconciled: { release: 'present' } } });
    }
    if (hang) await new Promise(() => {}); // 置いた直後に止まる
    return { distribution: { reconciled: { assets: 'match' } } };
  };
  try {
    const config = makeConfig(dir);
    let svc = await start(config, { executors: fakes(log, { publishing: publishing(true) }) });
    const body = Buffer.from('synthetic-archive-8');
    const args = { project: 'demo', version: '3.0.0', upload_id: await upload(svc, 'alice', body, { version: '3.0.0' }) };
    call(svc, 'alice', 'submit', { ...args, mode: 'verify' });
    await svc.runner.idle();
    const p = call(svc, 'alice', 'submit', { ...args, mode: 'publish' });
    await until(() => placed.length === 1);
    assert.equal(call(svc, 'alice', 'status', { job_id: p.job_id }).state, 'publishing');
    await svc.close();

    log.length = 0;
    svc = await start(config, { executors: fakes(log, { publishing: publishing(false) }) });
    try {
      await svc.runner.idle();
      const st = call(svc, 'alice', 'status', { job_id: p.job_id });
      assert.equal(st.state, 'succeeded');
      assert.deepEqual(st.distribution.reconciled, { release: 'present', assets: 'match', cask: 'match' });
      assert.deepEqual(placed, ['3.0.0']);
      assert.deepEqual(log, ['publishing', 'publish:published']); // 署名からはやり直さない
      assert.ok(svc.store.auditRows().some((r) => r.op === 'job-recovered' && r.subject === p.job_id));
      // 再呼び出しも同じジョブ
      assert.deepEqual(call(svc, 'alice', 'submit', { ...args, mode: 'publish' }), { ok: true, job_id: p.job_id, state: 'succeeded', deduplicated: true });
    } finally {
      await svc.close();
    }
  } finally {
    rmTmp(dir);
  }
});

function cli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, json: stdout ? JSON.parse(stdout) : null }));
  });
}

test('入口の葉（release の CLI）から socket 越しに、受付・送信・submit・status が通る。主体の無い socket は拒否', async () => {
  await withSvc(async (svc, { dir, config }) => {
    const env = cleanEnv(dir, { RELEASE_SERVICE_SOCKET: config.sockets[0].path });
    assert.equal(fs.statSync(config.sockets[0].path).mode & 0o777, 0o600);
    const body = Buffer.from('synthetic-archive-9');
    const pre = await cli(['prepare-upload', '--project', 'demo', '--version', '4.0.0', '--kind', 'cli-archive', '--bytes', String(body.length), '--sha256', sha(body)], env);
    assert.equal(pre.status, 0, JSON.stringify(pre.json));
    assert.equal((await put(svc.uploadPort, pre.json.upload.url, body)).status, 201);
    const sub = await cli(['submit', '--project', 'demo', '--version', '4.0.0', '--mode', 'verify', '--upload-id', pre.json.upload_id], env);
    assert.equal(sub.status, 0, JSON.stringify(sub.json));
    // 入口の process はもう居ない（切断）。ジョブはサービスの側で進む
    await svc.runner.idle();
    const st = await cli(['status', '--job-id', sub.json.job_id], env);
    assert.equal(st.status, 0);
    assert.deepEqual([st.json.state, st.json.project, st.json.version, st.json.mode], ['succeeded', 'demo', '4.0.0', 'verify']);
    assert.deepEqual(Object.keys(st.json.timestamps), ['queued_at', 'updated_at']);

    const anon = cleanEnv(dir, { RELEASE_SERVICE_SOCKET: config.sockets[1].path });
    const denied = await cli(['submit', '--project', 'demo', '--version', '4.0.0', '--mode', 'publish', '--upload-id', pre.json.upload_id], anon);
    assert.equal(denied.status, 1);
    assert.equal(denied.json.error_code, 'principal-unknown');
    assert.equal((await cli(['status', '--job-id', sub.json.job_id], anon)).json.error_code, 'principal-unknown');
  }, { executors: fakes([]) });
});

test('受付: 期限切れの受付を閉じ、保管の期限を過ぎて使われていない入力だけを消し、監査に残す', async () => {
  const { sweepUploads } = require('../service/src/receiver.ts');
  const DAY = 24 * 60 * 60 * 1000;
  const clock = { t: Date.parse('2026-01-01T00:00:00Z') };
  await withSvc(async (svc, { config }) => {
    const now = () => new Date(clock.t);
    const body = Buffer.from('synthetic-archive-sweep');
    const kept = await upload(svc, 'alice', body, { version: '3.0.0' });
    const pending = prepare(svc, 'alice', body, { version: '3.0.1' });
    assert.equal(pending.ok, true, JSON.stringify(pending));
    const file = svc.store.getUpload(kept).path;
    assert.equal(config.retentionDays, 30);

    // 保管の期限の前: 送られなかった受付は閉じ、確定した入力は残す
    clock.t += 29 * DAY;
    sweepUploads({ config, store: svc.store, now });
    assert.equal(svc.store.getUpload(pending.upload_id).state, 'expired');
    assert.equal(svc.store.getUpload(kept).state, 'finalized');
    assert.equal(fs.existsSync(file), true);
    assert.equal(svc.store.auditRows().some((r) => r.op === 'upload-deleted'), false);

    // 保管の期限の後: 使われていない入力を消す
    clock.t += 2 * DAY;
    sweepUploads({ config, store: svc.store, now });
    assert.equal(svc.store.getUpload(kept).state, 'deleted');
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(path.dirname(file)), false);
    const rows = svc.store.auditRows();
    assert.ok(rows.some((r) => r.op === 'upload-expired' && r.subject === pending.upload_id));
    assert.ok(rows.some((r) => r.op === 'upload-deleted' && r.subject === kept));

    // 消した入力では実行できない
    const s = call(svc, 'alice', 'submit', { project: 'demo', version: '3.0.0', mode: 'verify', upload_id: kept });
    assert.equal(s.error_code, 'upload-not-found');
    assert.equal(s.job_id, undefined);
  }, { clock });
});

function get(port, url) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: new URL(url).pathname }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: 0, error: e.code }));
  });
}

test('取得: succeeded のジョブの台帳にある成果物だけを、期限つき・1 回限りの token で返す。別の主体・未完了・無い名前・再発行前の token・期限切れ・大きさの違いを拒否する', async () => {
  const clock = { t: Date.parse('2026-01-01T00:00:00Z') };
  const signed = Buffer.from('signed-artifact-bytes');
  let dataDir;
  let hold;
  const gate = new Promise((r) => (hold = r));
  const executors = fakes([], {
    verifying: async (ctx) => {
      await gate;
      const out = path.join(dataDir, 'work', ctx.job.id, 'out');
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'out.zip'), signed);
      return { signing: { verified: true }, artifacts: [{ name: 'out.zip', sha256: sha(signed), bytes: signed.length }] };
    },
  });
  await withSvc(async (svc, { config }) => {
    dataDir = config.dataDir;
    const body = Buffer.from('synthetic-archive-dl');
    const id = await upload(svc, 'alice', body);
    const s = call(svc, 'alice', 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: id });
    assert.equal(s.ok, true, JSON.stringify(s));
    // 完了の前は取得口を出さない
    assert.equal(call(svc, 'alice', 'prepare-download', { job_id: s.job_id }).error_code, 'job-not-succeeded');
    hold();
    await svc.runner.idle();
    assert.equal(call(svc, 'alice', 'status', { job_id: s.job_id }).state, 'succeeded');

    // 別の主体・無い名前・path の形の名前
    assert.equal(call(svc, 'bob', 'prepare-download', { job_id: s.job_id }).error_code, 'job-not-found');
    assert.equal(call(svc, 'alice', 'prepare-download', { job_id: s.job_id, name: 'nope.zip' }).error_code, 'artifact-not-found');
    assert.equal(call(svc, 'alice', 'prepare-download', { job_id: s.job_id, name: '../out.zip' }).ok, false);
    assert.equal(call(svc, 'alice', 'prepare-download', { job_id: 'job_000000000000' }).error_code, 'job-not-found');

    const d1 = call(svc, 'alice', 'prepare-download', { job_id: s.job_id });
    assert.equal(d1.ok, true, JSON.stringify(d1));
    assert.equal(d1.download.method, 'GET');
    assert.ok(d1.download.url.startsWith('https://upload.example.invalid/d/'));
    assert.deepEqual(d1.artifact, { name: 'out.zip', sha256: sha(signed), bytes: signed.length });
    // 取得口へは書けない
    assert.equal((await put(svc.uploadPort, d1.download.url, body)).status, 405);
    // 発行し直すと古い token は使えない
    const d2 = call(svc, 'alice', 'prepare-download', { job_id: s.job_id, name: 'out.zip' });
    assert.equal(d2.ok, true);
    assert.equal((await get(svc.uploadPort, d1.download.url)).status, 409);
    const got = await get(svc.uploadPort, d2.download.url);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, signed);
    assert.equal(got.headers['x-content-sha256'], sha(signed));
    // 1 回だけ
    assert.equal((await get(svc.uploadPort, d2.download.url)).status, 409);
    // 知らない token
    assert.equal((await get(svc.uploadPort, 'https://upload.example.invalid/d/' + crypto.randomBytes(32).toString('base64url'))).status, 404);
    // 期限切れ
    const d3 = call(svc, 'alice', 'prepare-download', { job_id: s.job_id });
    clock.t += 601 * 1000;
    assert.equal((await get(svc.uploadPort, d3.download.url)).status, 410);
    assert.equal((await get(svc.uploadPort, d3.download.url)).status, 409);
    // 台帳と大きさが違う物は返さない
    const d4 = call(svc, 'alice', 'prepare-download', { job_id: s.job_id });
    fs.writeFileSync(path.join(dataDir, 'work', s.job_id, 'out', 'out.zip'), Buffer.from('tampered'));
    assert.equal((await get(svc.uploadPort, d4.download.url)).status, 404);
    // 同じ大きさで中身が違う物も返さない（SHA-256 を照合する）
    const outFile = path.join(dataDir, 'work', s.job_id, 'out', 'out.zip');
    const same = Buffer.from(signed);
    same[0] ^= 1;
    fs.writeFileSync(outFile, same);
    assert.equal((await get(svc.uploadPort, d4.download.url)).status, 404);
    // symlink は追わない
    fs.rmSync(outFile);
    fs.writeFileSync(outFile + '.real', signed);
    fs.symlinkSync(outFile + '.real', outFile);
    assert.equal((await get(svc.uploadPort, d4.download.url)).status, 404);
    // 物が無い時も返さない
    fs.rmSync(outFile);
    assert.equal((await get(svc.uploadPort, d4.download.url)).status, 404);
    // ここまでの拒否では token は使われていない。元へ戻すと取れ、並行の 2 本は 1 本だけが受け取る
    fs.writeFileSync(outFile, signed);
    const both = await Promise.all([get(svc.uploadPort, d4.download.url), get(svc.uploadPort, d4.download.url)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.deepEqual(both.find((r) => r.status === 200).body, signed);
    // token の生の値は台帳にも監査にも無い。監査には発行と受け渡しが残る
    const rows = JSON.stringify([svc.store.downloadsIn('used'), svc.store.downloadsIn('pending'), svc.store.downloadsIn('revoked'), svc.store.downloadsIn('expired'), svc.store.auditRows()]);
    for (const d of [d1, d2, d3, d4]) assert.equal(rows.includes(new URL(d.download.url).pathname.slice(3)), false);
    // 受け渡しの監査は応答を書き終えた後に書かれるので、書かれるのを待ってから確かめる。全量を渡した 2 回（d2・d4）は served で、aborted は無い
    const served = () => svc.store.auditRows().filter((r) => r.op === 'download-served').length;
    await until(() => served() >= 2);
    const ops = svc.store.auditRows().map((r) => r.op);
    for (const op of ['prepare-download', 'download-served', 'download-expired', 'download-mismatch']) assert.ok(ops.includes(op), op);
    assert.equal(served(), 2);
    assert.equal(ops.includes('download-aborted'), false);
  }, { executors, clock });
});

test('未登録の製品: 主体ごとの固定の署名ポリシーで受け、方式・identity は引数で変えられない。ポリシーの無い主体・publish・登録済み製品の権限なしは拒否', async () => {
  const seen = [];
  const policy = { kinds: ['app-archive', 'cli-archive'], maxBytes: 1 << 20, signing: { method: 'adhoc' } };
  const policies = { alice: policy, bob: policy };
  const signing = async (ctx) => {
    seen.push([ctx.job.principal, ctx.project.signing.method, ctx.project.unregistered === true]);
    return { signing: { method: ctx.project.signing.method, verified: false } };
  };
  await withSvc(async (svc) => {
    const body = Buffer.from('synthetic-unregistered-1');
    const args = { project: 'never-registered', version: '0.1.0' };
    const forged = { signing: { method: 'developer-id', certSha1: 'A'.repeat(40) }, identity: 'Developer ID Application: X', method: 'developer-id' };
    // ポリシーの無い主体は、未登録の製品を使えない
    assert.equal(prepare(svc, 'carol', body, args).error_code, 'project-unknown');
    // 登録済みの製品は grants だけで決まる（ポリシーへ落とさない）
    assert.equal(prepare(svc, 'bob', body, { project: 'hidden', kind: 'cli-archive' }).error_code, 'forbidden');
    // ポリシーに無い種類・上限超過
    assert.equal(prepare(svc, 'alice', body, { ...args, kind: 'source-archive' }).error_code, 'kind-not-allowed');
    assert.equal(prepare(svc, 'alice', body, { ...args, bytes: (1 << 20) + 1 }).error_code, 'upload-too-large');

    const id = await upload(svc, 'alice', body, { ...args, ...forged });
    const s = call(svc, 'alice', 'submit', { ...args, mode: 'verify', upload_id: id, ...forged });
    assert.equal(s.ok, true, JSON.stringify(s));
    await svc.runner.idle();
    const st = call(svc, 'alice', 'status', { job_id: s.job_id });
    assert.equal(st.state, 'succeeded', JSON.stringify(st));
    assert.equal(st.signing.method, 'adhoc');
    assert.equal(st.distribution, undefined);
    assert.deepEqual(seen, [['alice', 'adhoc', true]]);
    // 未登録の製品は公開できない（配布は呼び出し元）
    assert.equal(call(svc, 'alice', 'submit', { ...args, mode: 'publish', upload_id: id }).error_code, 'forbidden');
    // ほかの主体は、照会も取得もできない
    assert.equal(call(svc, 'bob', 'status', { job_id: s.job_id }).error_code, 'job-not-found');
    assert.equal(call(svc, 'bob', 'prepare-download', { job_id: s.job_id }).error_code, 'job-not-found');
    assert.equal(call(svc, 'bob', 'submit', { ...args, mode: 'verify', upload_id: id }).error_code, 'upload-not-found');
    // 同じ名前・同じ版でも、主体が違えば互いに妨げない。同じ主体の別の入力は拒否のまま
    const body2 = Buffer.from('synthetic-unregistered-2');
    const id2 = await upload(svc, 'bob', body2, args);
    const s2 = call(svc, 'bob', 'submit', { ...args, mode: 'verify', upload_id: id2 });
    assert.equal(s2.ok, true, JSON.stringify(s2));
    await svc.runner.idle();
    assert.equal(call(svc, 'bob', 'status', { job_id: s2.job_id }).state, 'succeeded');
    const id3 = await upload(svc, 'alice', body2, args);
    assert.equal(call(svc, 'alice', 'submit', { ...args, mode: 'verify', upload_id: id3 }).error_code, 'version-input-conflict');
    // 取得は、自分のジョブだけ
    assert.equal(call(svc, 'alice', 'prepare-download', { job_id: s.job_id }).ok, true);
    assert.equal(call(svc, 'alice', 'prepare-download', { job_id: s2.job_id }).error_code, 'job-not-found');
    // 台帳に publish の行が直接あっても、runner は未登録の製品を公開しない
    const u0 = svc.store.getUpload(id);
    svc.store.insertJob({ id: 'job-direct-publish', principal: 'alice', project: args.project, version: args.version, mode: 'publish', input_key: 'direct@alice', upload_id: id, kind: u0.kind, input_sha256: u0.sha256, input_bytes: u0.bytes });
    svc.runner.wake();
    await svc.runner.idle();
    const direct = svc.store.getJob('job-direct-publish');
    assert.equal(direct.state, 'failed', JSON.stringify(direct));
    assert.equal(direct.error_code, 'forbidden');
    assert.equal(direct.stage, 'validating');
    assert.equal(direct.blocker.resumable, false);
    // 掃除: 期限前の download は残し、期限を過ぎた pending だけを expired にして監査に残す
    const { sweepUploads } = require('../service/src/receiver.ts');
    const sweepCfg = { retentionDays: 36500 };
    const live = svc.store.downloadsIn('pending');
    assert.ok(live.length >= 1);
    sweepUploads({ config: sweepCfg, store: svc.store, now: () => new Date(0) });
    assert.equal(svc.store.downloadsIn('pending').length, live.length);
    sweepUploads({ config: sweepCfg, store: svc.store, now: () => new Date('2099-01-01T00:00:00Z') });
    assert.equal(svc.store.downloadsIn('pending').length, 0);
    const gone = svc.store.downloadsIn('expired').map((d) => d.id);
    for (const d of live) {
      assert.ok(gone.includes(d.id));
      assert.ok(svc.store.auditRows().some((r) => r.op === 'download-expired' && r.subject === d.id));
    }
  }, { executors: fakes([], { signing }), over: { policies } });

  // 設定: ポリシーには権限・配布・updater を書けない。主体の名前も検査する
  for (const bad of [
    { 'Bad Name': policy },
    { alice: { ...policy, grants: { alice: ['publish'] } } },
    { alice: { ...policy, distribution: { visibility: 'public', returnUrls: true } } },
    { alice: { kinds: ['app-archive'], maxBytes: 1, signing: { method: 'adhoc' }, output: { format: 'dmg', updater: {} } } },
    { alice: { ...policy, signing: { method: 'none' } } },
    { alice: 1 },
  ]) {
    assert.throws(() => makeConfig('/tmp/rsv-none', { policies: bad }), /管理設定が不正/, JSON.stringify(bad));
  }
  assert.deepEqual(makeConfig('/tmp/rsv-none').policies, {});
});

test('ジョブの参照の引き継ぎ（readAs）: 許された主体は前の主体のジョブを照会・取得・出し直しでき、逆向きと、許されていない主体は拒否のまま', async () => {
  await withSvc(async (svc) => {
    const body = Buffer.from('synthetic-archive-readas');
    const id = await upload(svc, 'alice', body);
    const s = call(svc, 'alice', 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: id });
    assert.equal(s.ok, true, JSON.stringify(s));
    await svc.runner.idle();
    assert.equal(call(svc, 'alice', 'status', { job_id: s.job_id }).state, 'succeeded');
    // bob は alice のジョブを読める（照会・取得）
    const st = call(svc, 'bob', 'status', { job_id: s.job_id });
    assert.equal(st.ok, true, JSON.stringify(st));
    assert.equal(st.state, 'succeeded');
    assert.equal(call(svc, 'bob', 'prepare-download', { job_id: s.job_id }).ok, true);
    // bob が同じ入力を出し直すと、alice のジョブをそのまま返す（重複させない・forbidden にしない）
    const idB = await upload(svc, 'bob', body);
    const sB = call(svc, 'bob', 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: idB });
    assert.equal(sB.ok, true, JSON.stringify(sB));
    assert.equal(sB.job_id, s.job_id);
    // 逆向きは無い: alice は bob のジョブを読めない
    const body2 = Buffer.from('synthetic-archive-readas-2');
    const id2 = await upload(svc, 'bob', body2, { version: '2.0.0' });
    const s2 = call(svc, 'bob', 'submit', { project: 'demo', version: '2.0.0', mode: 'verify', upload_id: id2 });
    assert.equal(s2.ok, true, JSON.stringify(s2));
    await svc.runner.idle();
    assert.equal(call(svc, 'bob', 'status', { job_id: s2.job_id }).state, 'succeeded');
    assert.equal(call(svc, 'alice', 'status', { job_id: s2.job_id }).error_code, 'job-not-found');
    assert.equal(call(svc, 'alice', 'prepare-download', { job_id: s2.job_id }).error_code, 'job-not-found');
    // 許されていない主体は読めない
    assert.equal(call(svc, 'carol', 'status', { job_id: s.job_id }).error_code, 'job-not-found');
    assert.equal(call(svc, 'carol', 'prepare-download', { job_id: s.job_id }).error_code, 'job-not-found');
    // 参照だけに効く: 権限（grants）は増えない（bob に publish は無い）
    assert.equal(call(svc, 'bob', 'submit', { project: 'demo', version: '1.0.0', mode: 'publish', upload_id: idB }).error_code, 'forbidden');
  }, { executors: fakes([]), over: { readAs: { bob: ['alice'] } } });

  // 設定: 形の不正を拒否する。書かなければ空
  for (const bad of [{ 'Bad Name': ['alice'] }, { bob: [] }, { bob: ['bob'] }, { bob: 'alice' }, { bob: ['alice', 'alice'] }, { bob: ['Bad Name'] }, 1]) {
    assert.throws(() => makeConfig('/tmp/rsv-none', { readAs: bad }), /管理設定が不正/, JSON.stringify(bad));
  }
  assert.deepEqual(makeConfig('/tmp/rsv-none').readAs, {});
  assert.deepEqual(makeConfig('/tmp/rsv-none', { readAs: { bob: ['alice'] } }).readAs, { bob: ['alice'] });
});

test('受け渡し口の証明書: TLS を終端する設定では prepare-upload・prepare-download の応答に証明書が載り、その 1 枚に固定して送れる', async () => {
  const https = require('node:https');
  const { spawnSync } = require('node:child_process');
  const dir = makeTmp('rsv-tls-');
  let svc;
  try {
    const crt = path.join(dir, 'tls.crt');
    const key = path.join(dir, 'tls.key');
    // SAN は接続先（127.0.0.1）と合わせない: 固定は SAN に頼らない
    const o = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=pin-test'], { encoding: 'utf8' });
    assert.equal(o.status, 0, o.stderr);
    const fp = new crypto.X509Certificate(fs.readFileSync(crt)).fingerprint256.replace(/:/g, '').toLowerCase();
    const config = makeConfig(dir, { upload: { listen: { host: '127.0.0.1', port: 0 }, publicBase: 'https://upload.example.invalid', ttlSeconds: 600, tls: { certFile: crt, keyFile: key } } });
    svc = await start(config, { executors: fakes([]) });
    const body = Buffer.from('tls-pin');
    const r = prepare(svc, 'alice', body);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.upload.tls.cert_sha256, fp);
    assert.equal(new crypto.X509Certificate(r.upload.tls.cert_pem).fingerprint256.replace(/:/g, '').toLowerCase(), fp);
    assert.ok(!/PRIVATE KEY/.test(JSON.stringify(r)));
    const send = (tls, method, pathname, data) => new Promise((resolve) => {
      const req = https.request({
        host: '127.0.0.1', port: svc.uploadPort, method, path: pathname,
        headers: data ? { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length } : {},
        ca: tls.cert_pem,
        checkServerIdentity: (_h, cert) => (sha(cert.raw) === tls.cert_sha256 ? undefined : new Error('pin-mismatch')),
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', (e) => resolve(`error:${e.message}`));
      req.end(data);
    });
    // 指紋が違えば送らない
    assert.equal(await send({ cert_pem: r.upload.tls.cert_pem, cert_sha256: '0'.repeat(64) }, 'PUT', new URL(r.upload.url).pathname, body), 'error:pin-mismatch');
    assert.equal(await send(r.upload.tls, 'PUT', new URL(r.upload.url).pathname, body), 201);
    const s = call(svc, 'alice', 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: r.upload_id });
    assert.equal(s.ok, true, JSON.stringify(s));
    await until(() => call(svc, 'alice', 'status', { job_id: s.job_id }).state === 'succeeded');
    const d = call(svc, 'alice', 'prepare-download', { job_id: s.job_id, name: 'out.zip' });
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.equal(d.download.tls.cert_sha256, fp);
    assert.equal(d.download.tls.cert_pem, r.upload.tls.cert_pem);
    assert.ok(!/PRIVATE KEY/.test(JSON.stringify(d)));
  } finally {
    if (svc) await svc.close();
    rmTmp(dir);
  }
  // TLS を service が終端しない設定では載せない
  await withSvc(async (plain) => {
    const r = prepare(plain, 'alice', Buffer.from('x'));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.upload.tls, undefined);
  }, { executors: fakes([]) });
});
