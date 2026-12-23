'use strict';
// 入口の葉（release の CLI）の上限つき再試行（docs/on-demand-signing.md 4 章）。
// 偽の Unix socket server だけを使う。実物の service・LAN には接続しない。

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const { ROOT, makeTmp, rmTmp, cleanEnv } = require('./helpers/env');

// dist ではなく source の入口を走らせる（dist は統合の時に SB-A が build する。この test は build 前の木でも再試行を確かめる）。
const CLI = path.join(ROOT, 'tools', 'release', 'src', 'cli.ts');
const ARGV = ['status', '--job-id', 'job_01JF3ZB7QH'];
const OK = { ok: true, job_id: 'job_01JF3ZB7QH', state: 'succeeded' };

function run(env, argv = ARGV) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [CLI, ...argv], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (status) => {
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        // JSON でない出力
      }
      resolve({ status, stdout, stderr, json, ms: Date.now() - t0 });
    });
  });
}

/**
 * 偽の server。behave(n) は n 本目の接続（1 始まり）への応答を返す。
 * null: 要求を読んだ後、応答せずに切る。'drop': 要求を読む前に切る。文字列: そのまま返す。それ以外: 1 行の JSON で返す。
 */
function listen(sock, behave) {
  const seen = [];
  let conns = 0;
  const server = net.createServer((c) => {
    const n = ++conns;
    const out = behave(n);
    c.on('error', () => {});
    if (out === 'drop') return c.destroy();
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      seen.push(JSON.parse(buf.slice(0, nl)));
      if (out === null) return c.destroy();
      c.end(typeof out === 'string' ? out : JSON.stringify(out) + '\n');
    });
  });
  return new Promise((resolve) => server.listen(sock, () => resolve({ seen, count: () => conns, close: () => new Promise((r) => server.close(r)) })));
}

async function withDir(fn) {
  const home = makeTmp('rel-retry-');
  const sock = path.join(home, 's.sock');
  const servers = [];
  try {
    return await fn({
      home,
      sock,
      env: (waitMs) => cleanEnv(home, { RELEASE_SERVICE_SOCKET: sock, RELEASE_SERVICE_WAIT_MS: String(waitMs) }),
      serve: async (behave) => {
        const s = await listen(sock, behave);
        servers.push(s);
        return s;
      },
    });
  } finally {
    for (const s of servers) await s.close();
    rmTmp(home);
  }
}

test('再試行: socket がまだ無い時は待ってやり直し、出来た後の応答をそのまま返す（要求は 1 回だけ届く）', async () => {
  await withDir(async ({ env, serve }) => {
    const pending = run(env(10_000));
    await new Promise((r) => setTimeout(r, 500));
    const svc = await serve(() => OK);
    const r = await pending;
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.json, OK);
    assert.equal(svc.seen.length, 1);
    assert.deepEqual(svc.seen[0], { v: 1, op: 'status', args: { job_id: 'job_01JF3ZB7QH' } });
    assert.ok(r.ms >= 400, `早すぎる: ${r.ms}`);
  });
});

test('再試行: 応答の 1 行より前に切れた接続はやり直す（読む前に切れた・読んだ後に切れた）', async () => {
  await withDir(async ({ env, serve }) => {
    const svc = await serve((n) => (n === 1 ? 'drop' : n === 2 ? null : OK));
    const r = await run(env(10_000));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.json, OK);
    assert.equal(svc.count(), 3);
  });
});

test('再試行: 応答を 1 行受けたら、拒否でも壊れた応答でもやり直さない', async () => {
  await withDir(async ({ env, serve }) => {
    const svc = await serve((n) => (n === 1 ? { ok: false, error_code: 'job-not-found', error: '合成' } : n === 2 ? 'not json\n' : OK));
    const denied = await run(env(10_000));
    assert.equal(denied.status, 1);
    assert.equal(denied.json.error_code, 'job-not-found');
    assert.equal(svc.count(), 1);
    const broken = await run(env(10_000));
    assert.equal(broken.status, 4);
    assert.equal(broken.json.error_code, 'service-unavailable');
    assert.equal(svc.count(), 2);
    assert.ok(denied.ms < 5000 && broken.ms < 5000, `${denied.ms} ${broken.ms}`);
  });
});

test('再試行: 制限時間を過ぎたら service-unavailable（終了 4）。回数は有限で、socket の path は出さない', async () => {
  await withDir(async ({ home, env, serve }) => {
    // socket が無いまま
    const none = await run(env(600));
    assert.equal(none.status, 4);
    assert.equal(none.json.error_code, 'service-unavailable');
    assert.ok(none.ms < 5000, `長すぎる: ${none.ms}`);
    assert.equal((none.stdout + none.stderr).includes(home), false);
    // いつも応答の前に切れる
    const svc = await serve(() => null);
    const cut = await run(env(600));
    assert.equal(cut.status, 4);
    assert.equal(cut.json.error_code, 'service-unavailable');
    assert.equal(cut.json.error, '応答の前に接続が切れた');
    assert.ok(svc.count() >= 2 && svc.count() <= 8, `接続の数: ${svc.count()}`);
    assert.ok(cut.ms < 5000, `長すぎる: ${cut.ms}`);
    assert.equal((cut.stdout + cut.stderr).includes(home), false);
  });
});

test('再試行: 応答が来ないままの接続は、制限時間で 1 回だけ切る（やり直さない）', async () => {
  await withDir(async ({ env, sock }) => {
    let conns = 0;
    const held = [];
    const server = net.createServer((c) => {
      conns++;
      held.push(c);
      c.on('error', () => {});
    });
    await new Promise((r) => server.listen(sock, r));
    try {
      const r = await run(env(500));
      assert.equal(r.status, 4);
      assert.equal(r.json.error_code, 'service-unavailable');
      assert.equal(r.json.error, '応答が時間内に無い');
      assert.equal(conns, 1);
    } finally {
      for (const c of held) c.destroy();
      await new Promise((r) => server.close(r));
    }
  });
});

test('再試行: socket の場所に通常の file がある時（設定の誤り）は、待たずに終了 4', async () => {
  await withDir(async ({ env, sock }) => {
    fs.writeFileSync(sock, '');
    const r = await run(env(10_000));
    assert.equal(r.status, 4);
    assert.equal(r.json.error_code, 'service-unavailable');
    assert.ok(r.ms < 5000, `待っている: ${r.ms}`);
  });
});

test('再試行: 使い方の誤りは今までどおり終了 2 で、接続しない', async () => {
  await withDir(async ({ env, serve }) => {
    const svc = await serve(() => OK);
    const r = await run(env(10_000), ['status']);
    assert.equal(r.status, 2);
    assert.equal(svc.count(), 0);
  });
});

test('再試行: socket が無い間に同時に呼んだ葉は、出来た後にそれぞれ 1 回だけ届いて応答を受ける。続けて呼んでも 1 回ずつ', async () => {
  await withDir(async ({ env, serve }) => {
    const ids = Array.from({ length: 8 }, (_, i) => `job_01JF3ZB7Q${i}`);
    const pending = ids.map((id) => run(env(10_000), ['status', '--job-id', id]));
    await new Promise((r) => setTimeout(r, 400));
    const svc = await serve(() => OK);
    const results = await Promise.all(pending);
    for (const r of results) {
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.json, OK);
    }
    assert.equal(svc.seen.length, ids.length);
    assert.deepEqual(svc.seen.map((q) => q.args.job_id).sort(), ids);
    for (const q of svc.seen) assert.deepEqual(Object.keys(q).sort(), ['args', 'op', 'v']);
    // 続けて呼ぶ: 1 回の呼び出しは 1 本の接続
    const before = svc.count();
    for (let i = 0; i < 3; i++) assert.equal((await run(env(10_000))).status, 0);
    assert.equal(svc.count(), before + 3);
  });
});

test('再試行: 待ち時間の設定が範囲外・形の違う時は既定の時間で待つ（短い値として扱わない）', async () => {
  await withDir(async ({ home, sock, serve }) => {
    const bad = ['0', '50', '99', '-1', '1e3', 'abc', '120001', '1234567'];
    const runs = bad.map((v) => run(cleanEnv(home, { RELEASE_SERVICE_SOCKET: sock, RELEASE_SERVICE_WAIT_MS: v })));
    await new Promise((r) => setTimeout(r, 700));
    const svc = await serve(() => OK);
    const rs = await Promise.all(runs);
    rs.forEach((r, i) => {
      assert.equal(r.status, 0, `${bad[i]}: ${r.stderr}`);
      assert.deepEqual(r.json, OK);
    });
    assert.equal(svc.seen.length, bad.length);
  });
});
