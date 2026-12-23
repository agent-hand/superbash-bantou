'use strict';
// release（受付と照会の窓口）: 引数の検査、常駐サービス（test では偽の Unix socket の server）とのやり取り、終了 code、契約文書との照合。

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const { ROOT, MANIFEST, makeTmp, rmTmp, cleanEnv } = require('./helpers/env');
const { leaves, findLeaf, buildArgv } = require('./helpers/spec-in');
const { loadDef } = require('./helpers/cli-def');
const { KINDS, MODES } = require('../tools/release/src/lib/validate.ts');

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const CLI = path.join(ROOT, 'tools', 'release', 'dist', 'cli.mjs');
const DOC = fs.readFileSync(path.join(ROOT, 'docs', 'release-service.md'), 'utf8');
const SHA = 'a'.repeat(64);

/** 偽の server が同じ process に居るので、子 process は待たずに起動する。 */
function run(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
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
        // 使い方の誤りは stdout が空
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

function serve(sock, reply) {
  const seen = [];
  const server = net.createServer((c) => {
    let buf = '';
    c.on('error', () => {});
    c.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      seen.push(req);
      const out = typeof reply === 'function' ? reply(req) : reply;
      c.end(typeof out === 'string' ? out : JSON.stringify(out) + '\n');
    });
  });
  return new Promise((resolve) => server.listen(sock, () => resolve({ seen, close: () => new Promise((r) => server.close(r)) })));
}

async function withService(reply, fn) {
  const home = makeTmp('rel-');
  const sock = path.join(home, 's.sock');
  const svc = await serve(sock, reply);
  try {
    return await fn({ env: cleanEnv(home, { RELEASE_SERVICE_SOCKET: sock }), seen: svc.seen, sock });
  } finally {
    await svc.close();
    rmTmp(home);
  }
}

const argvOf = (name, args) => buildArgv(findLeaf(manifest, 'release', name), args);

test('release: 葉は 4 つで、製品・署名方式・配布先・path・URL を引数に持たない', () => {
  const ls = leaves(manifest, 'release');
  assert.deepEqual(ls.map((l) => l.name), ['release prepare-upload', 'release submit', 'release status', 'release prepare-download']);
  const keys = ls.flatMap((l) => Object.keys(l.node.spec.in.options));
  assert.deepEqual([...new Set(keys)].sort(), ['bytes', 'commit', 'jobId', 'kind', 'mode', 'name', 'project', 'sha256', 'uploadId', 'version']);
  for (const l of ls) {
    assert.deepEqual(l.node.spec.in.positionals, []);
    assert.deepEqual(Object.keys(l.node.spec.out.exitCodes), ['0', '1', '2', '4']);
    assert.ok(l.node.spec.usage.startsWith(`release ${l.head.join(' ')}`), l.node.spec.usage);
    for (const o of Object.values(l.node.spec.in.options)) assert.ok(l.node.spec.usage.includes(o.flag), `${l.name} の usage に ${o.flag}`);
  }
});

test('release: 契約文書（docs/release-service.md）の呼び出し例は manifest の引数で組め、種類・mode・葉が文書にある', () => {
  const examples = DOC.split('\n').filter((line) => line.startsWith('{"name": "release '));
  assert.equal(examples.length, 4);
  const { parse } = loadDef('release');
  for (const line of examples) {
    const { name, args } = JSON.parse(line);
    const parsed = parse(argvOf(name, args));
    assert.equal(`release ${parsed.subcommand}`, name);
    assert.deepEqual(Object.keys(parsed.values).sort(), Object.keys(args).sort());
  }
  for (const l of leaves(manifest, 'release')) {
    assert.ok(DOC.includes(`\`${l.name}\``), `文書に ${l.name}`);
    for (const key of Object.keys(l.node.spec.in.options)) assert.ok(DOC.includes(`\`${key}\``), `文書に ${l.name} の ${key}`);
  }
  for (const w of [...KINDS, ...MODES, 'service-unavailable', 'RELEASE_SERVICE_SOCKET']) assert.ok(DOC.includes(w), `文書に ${w}`);
});

test('release: 使い方の誤りは終了 2 で、サービスへは何も送らない', async () => {
  await withService({ ok: true }, async ({ env, seen }) => {
    const base = { project: 'binone', version: '1.4.0' };
    const bad = [
      ['release prepare-upload', { ...base, kind: 'app-archive', bytes: '10' }],
      ['release prepare-upload', { ...base, kind: 'dmg', bytes: '10', sha256: SHA }],
      ['release prepare-upload', { ...base, kind: 'app-archive', bytes: '0', sha256: SHA }],
      ['release prepare-upload', { ...base, kind: 'app-archive', bytes: '10', sha256: SHA.toUpperCase() }],
      ['release prepare-upload', { project: '../x', version: '1.4.0', kind: 'app-archive', bytes: '10', sha256: SHA }],
      ['release prepare-upload', { project: 'binone', version: '-1', kind: 'app-archive', bytes: '10', sha256: SHA }],
      ['release submit', { ...base, mode: 'verify' }],
      ['release submit', { ...base, mode: 'verify', uploadId: 'upl_01JF3Z8K2M', commit: 'b'.repeat(40) }],
      ['release submit', { ...base, mode: 'sign', uploadId: 'upl_01JF3Z8K2M' }],
      ['release submit', { ...base, mode: 'verify', commit: 'main' }],
      ['release submit', { ...base, mode: 'verify', uploadId: '/tmp/a.zip' }],
      ['release status', {}],
      ['release status', { jobId: 'upl_01JF3Z8K2M' }],
      ['release prepare-download', {}],
      ['release prepare-download', { jobId: 'upl_01JF3Z8K2M' }],
      ['release prepare-download', { jobId: 'job_01JF3ZB7QH', name: 'a/b.zip' }],
    ];
    for (const [name, args] of bad) {
      const r = await run(argvOf(name, args), env);
      assert.equal(r.status, 2, `${name} ${JSON.stringify(args)}: ${r.stderr}`);
      assert.equal(r.stdout, '');
    }
    for (const argv of [['submit', '--identity', 'x'], ['submit', '--project', 'binone', '--', 'extra'], ['status', '-h'], ['sign']]) {
      assert.equal((await run(argv, env)).status, 2, argv.join(' '));
    }
    assert.deepEqual(seen, []);
  });
});

test('release: 葉ごとに 1 行の JSON で要求し、応答をそのまま stdout に出す（終了 0）', async () => {
  const replies = {
    'prepare-upload': { ok: true, upload_id: 'upl_01JF3Z8K2M', expires_at: '2026-12-22T03:10:00Z', upload: { method: 'PUT', url: 'x', headers: {} } },
    submit: { ok: true, job_id: 'job_01JF3ZB7QH', state: 'queued', deduplicated: false },
    status: { ok: true, job_id: 'job_01JF3ZB7QH', state: 'failed', error_code: 'cask-update-failed' },
    'prepare-download': { ok: true, download_id: 'dl_01JF3ZD4TN', expires_at: '2026-12-22T03:40:00Z', artifact: { name: 'out.zip', sha256: SHA, bytes: 10 }, download: { method: 'GET', url: 'x' } },
  };
  await withService((req) => replies[req.op], async ({ env, seen, sock }) => {
    const calls = [
      ['release prepare-upload', { project: 'binone', version: '1.4.0', kind: 'app-archive', bytes: '48211034', sha256: SHA }, { project: 'binone', version: '1.4.0', kind: 'app-archive', bytes: 48211034, sha256: SHA }],
      ['release submit', { project: 'binone', version: '1.4.0', mode: 'verify', uploadId: 'upl_01JF3Z8K2M' }, { project: 'binone', version: '1.4.0', mode: 'verify', upload_id: 'upl_01JF3Z8K2M' }],
      ['release submit', { project: 'binone', version: '1.4.0', mode: 'publish', commit: 'b'.repeat(40) }, { project: 'binone', version: '1.4.0', mode: 'publish', commit: 'b'.repeat(40) }],
      ['release status', { jobId: 'job_01JF3ZB7QH' }, { job_id: 'job_01JF3ZB7QH' }],
      ['release prepare-download', { jobId: 'job_01JF3ZB7QH' }, { job_id: 'job_01JF3ZB7QH' }],
      ['release prepare-download', { jobId: 'job_01JF3ZB7QH', name: 'out.zip' }, { job_id: 'job_01JF3ZB7QH', name: 'out.zip' }],
    ];
    for (const [name, args, sent] of calls) {
      const op = name.slice('release '.length);
      const r = await run(argvOf(name, args), env);
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      assert.deepEqual(r.json, replies[op]);
      assert.equal(r.stderr, '');
      assert.deepEqual(seen.at(-1), { v: 1, op, args: sent });
      assert.equal((r.stdout + r.stderr).includes(sock), false);
    }
    assert.equal(seen.length, calls.length);
  });
});

test('release: サービスの拒否は終了 1（error_code つき）。status はジョブが failed でも 0', async () => {
  await withService({ ok: false, error_code: 'forbidden', error: '権限が無い' }, async ({ env }) => {
    const r = await run(argvOf('release submit', { project: 'binone', version: '1.4.0', mode: 'publish', uploadId: 'upl_01JF3Z8K2M' }), env);
    assert.equal(r.status, 1);
    assert.deepEqual(r.json, { ok: false, error_code: 'forbidden', error: '権限が無い' });
    assert.equal(r.stderr, 'release: forbidden\n');
  });
});

test('release: サービスに届かない・応答が壊れている時は終了 4（service-unavailable）。socket の path は出さない', async () => {
  const home = makeTmp('rel-');
  try {
    const argv = argvOf('release status', { jobId: 'job_01JF3ZB7QH' });
    const missing = path.join(home, 'none.sock');
    for (const sock of ['', 'relative.sock', missing]) {
      const r = await run(argv, cleanEnv(home, { RELEASE_SERVICE_SOCKET: sock, RELEASE_SERVICE_WAIT_MS: '300' }));
      assert.equal(r.status, 4, `${sock}: ${r.stderr}`);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.error_code, 'service-unavailable');
      assert.equal((r.stdout + r.stderr).includes(home), false);
    }
  } finally {
    rmTmp(home);
  }
  for (const broken of ['not json\n', '[]\n', '{"ok":"yes"}\n', '']) {
    await withService(broken, async ({ env }) => {
      const r = await run(argvOf('release status', { jobId: 'job_01JF3ZB7QH' }), { ...env, RELEASE_SERVICE_WAIT_MS: '300' });
      assert.equal(r.status, 4, JSON.stringify(broken));
      assert.equal(r.json.error_code, 'service-unavailable');
    });
  }
});

test('release: help は定義を出す', async () => {
  const home = makeTmp('rel-');
  try {
    const env = cleanEnv(home);
    const all = await run(['help'], env);
    assert.equal(all.status, 0, all.stderr);
    assert.equal(all.json.tool, 'release');
    assert.deepEqual(all.json.commands, manifest.commands.filter((c) => c.tool === 'release'));
    for (const l of leaves(manifest, 'release')) {
      assert.deepEqual((await run(['help', ...l.head], env)).json, l.node);
      assert.deepEqual((await run(['help', ...l.name.split(' ')], env)).json, l.node);
    }
  } finally {
    rmTmp(home);
  }
});
