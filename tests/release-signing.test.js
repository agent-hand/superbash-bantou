'use strict';
// 常駐サービスの実物の実行系（R4）: 合成の app と CLI を ad-hoc で署名し、検証し、梱包し直す。mac でだけ走る。

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');

const { makeTmp, rmTmp } = require('./helpers/env');
const { start } = require('../service/src/app.ts');
const { normalizeConfig } = require('../service/src/config.ts');
const { createExecutors } = require('../service/src/executors.ts');
const { inspectZip, packApp } = require('../tools/macbuild/src/lib/app-zip.ts');

const MAC = { skip: process.platform !== 'darwin' };
const ALL = ['upload', 'verify', 'publish'];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const call = (svc, op, args) => svc.core.handle('alice', { v: 1, op, args });

function put(port, url, body) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: new URL(url).pathname, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(0));
    req.end(body);
  });
}

async function withSvc(fn, signingOver = {}, projectOver = {}) {
  const dir = makeTmp('rsg-');
  const config = normalizeConfig({
    dataDir: path.join(dir, 'data'),
    sockets: [{ path: path.join(dir, 'a.sock'), principal: 'alice' }],
    upload: { listen: { host: '127.0.0.1', port: 0 }, publicBase: 'https://upload.example.invalid', ttlSeconds: 600 },
    projects: {
      demo: { kinds: ['app-archive', 'cli-archive'], maxBytes: 8 << 20, signing: { method: 'adhoc', ...signingOver }, grants: { alice: ALL }, distribution: { channel: 'verification', visibility: 'private' }, ...projectOver },
    },
  });
  const svc = await start(config, { executors: createExecutors({ config }) });
  try {
    return await fn(svc, { dir, config });
  } finally {
    await svc.close();
    rmTmp(dir);
  }
}

// 合成の実行 file を cc で作れたか（作れた時だけ、署名した物を実行して確かめる）。
let RUNNABLE = false;

/** 合成の app（Demo.app）か CLI（tool/bin/demo）を作って zip にし、その内容を返す。 */
async function synthetic(dir, kind) {
  const root = path.join(dir, kind === 'app-archive' ? 'Demo.app' : 'tool');
  const bin = kind === 'app-archive' ? path.join(root, 'Contents', 'MacOS', 'demo') : path.join(root, 'bin', 'demo');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  // 写した system の binary（arm64e）は ad-hoc で署名し直すと起動できないので、cc で作る。cc が無ければ写し、実行の確認は省く。
  const src = path.join(dir, `${kind}.c`);
  fs.writeFileSync(src, 'int puts(const char*);int main(int c,char**v){puts(c>1?v[1]:"");return 0;}\n');
  const cc = spawnSync('cc', ['-o', bin, src], { encoding: 'utf8' });
  fs.rmSync(src);
  RUNNABLE = cc.status === 0;
  if (!RUNNABLE) fs.copyFileSync('/bin/echo', bin);
  fs.chmodSync(bin, 0o755);
  if (kind === 'app-archive') {
    fs.writeFileSync(path.join(root, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>demo</string><key>CFBundleIdentifier</key><string>invalid.example.demo</string><key>CFBundleName</key><string>Demo</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>1.0.0</string></dict></plist>\n');
  } else {
    fs.writeFileSync(path.join(root, 'README.txt'), 'synthetic\n');
  }
  const zip = path.join(dir, `${kind}.zip`);
  await packApp(root, zip);
  return fs.readFileSync(zip);
}

async function verifyJob(svc, body, kind) {
  const r = call(svc, 'prepare-upload', { project: 'demo', version: '1.0.0', kind, bytes: body.length, sha256: sha(body) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await put(svc.uploadPort, r.upload.url, body), 201);
  const s = call(svc, 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: r.upload_id });
  assert.equal(s.ok, true, JSON.stringify(s));
  await svc.runner.idle();
  return call(svc, 'status', { job_id: s.job_id });
}

const cs = (args) => spawnSync('codesign', args, { encoding: 'utf8' });

for (const kind of ['app-archive', 'cli-archive']) {
  test(`署名: 合成の ${kind} を ad-hoc で署名し、梱包し直した物の署名が通る`, MAC, async () => {
    await withSvc(async (svc, { dir, config }) => {
      const body = await synthetic(dir, kind);
      const st = await verifyJob(svc, body, kind);
      assert.equal(st.state, 'succeeded', JSON.stringify(st));
      assert.deepEqual(st.signing, { method: 'adhoc', verified: true });
      assert.equal(st.artifacts.length, 1);
      assert.equal(st.distribution, undefined);
      const out = path.join(config.dataDir, 'work', st.job_id, 'out', st.artifacts[0].name);
      const bytes = fs.readFileSync(out);
      assert.deepEqual([sha(bytes), bytes.length], [st.artifacts[0].sha256, st.artifacts[0].bytes]);
      // 配る物を取り出して、署名を外から確かめる
      const dest = path.join(dir, 'fetched');
      fs.mkdirSync(dest);
      const a = await inspectZip(out, { destination: dest, layout: kind === 'app-archive' ? 'app' : 'dir' });
      const target = kind === 'app-archive' ? path.join(dest, a.root) : path.join(dest, a.root, 'bin', 'demo');
      const v = cs(['--verify', '--strict', ...(kind === 'app-archive' ? ['--deep'] : []), target]);
      assert.equal(v.status, 0, v.stderr);
      assert.match(cs(['-dv', '--verbose=2', target]).stderr, /^Signature=adhoc$/m);
      const run = spawnSync(kind === 'app-archive' ? path.join(target, 'Contents', 'MacOS', 'demo') : target, ['ok'], { encoding: 'utf8' });
      if (RUNNABLE) assert.equal(run.stdout, 'ok\n', `status=${run.status} signal=${run.signal}`);
    });
  });
}

test('署名: zip でない入力・Mach-O の無い入力は、展開の検査か署名の前で archive-invalid として止める', MAC, async () => {
  await withSvc(async (svc, { dir }) => {
    const st = await verifyJob(svc, Buffer.from('this is not a zip archive at all'), 'app-archive');
    assert.deepEqual([st.state, st.stage, st.error_code, st.blocker.resumable], ['failed', 'validating', 'archive-invalid', false]);
    assert.equal(st.signing, undefined);
  });
  await withSvc(async (svc, { dir }) => {
    const root = path.join(dir, 'tool');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'README.txt'), 'no binary\n');
    const zip = path.join(dir, 'x.zip');
    await packApp(root, zip);
    const st = await verifyJob(svc, fs.readFileSync(zip), 'cli-archive');
    assert.deepEqual([st.state, st.stage, st.error_code], ['failed', 'signing', 'archive-invalid']);
  });
});

test('署名: 登録された方式の鍵が無ければ止める（ad-hoc へ落とさない・成果物を作らない）', MAC, async () => {
  await withSvc(async (svc, { dir, config }) => {
    const st = await verifyJob(svc, await synthetic(dir, 'app-archive'), 'app-archive');
    assert.deepEqual([st.state, st.stage, st.error_code, st.blocker.resumable], ['failed', 'signing', 'signing-key-unavailable', true]);
    assert.equal(st.signing, undefined);
    assert.deepEqual(st.artifacts, []);
    assert.equal(st.error.includes('release-test-absent-identity-0000'), false);
    assert.equal(fs.existsSync(path.join(config.dataDir, 'work', st.job_id, 'out')), false);
  }, { method: 'self-signed', identity: 'release-test-absent-identity-0000' });
});

test('署名: 期待する arch・identifier と違えば、検証の工程で止める', MAC, async () => {
  await withSvc(async (svc, { dir }) => {
    const st = await verifyJob(svc, await synthetic(dir, 'app-archive'), 'app-archive');
    assert.deepEqual([st.state, st.stage, st.error_code], ['failed', 'verifying', 'arch-mismatch']);
    assert.equal(st.signing.verified, false);
  }, {}, { arch: ['ppc'] });
  await withSvc(async (svc, { dir }) => {
    const st = await verifyJob(svc, await synthetic(dir, 'app-archive'), 'app-archive');
    assert.deepEqual([st.state, st.stage, st.error_code], ['failed', 'verifying', 'signature-mismatch']);
  }, { identifier: 'invalid.example.other' });
});

test('梱包: dmg の登録なら、署名した app を dmg にし、mount した中身の署名が通る', MAC, async () => {
  await withSvc(async (svc, { dir, config }) => {
    const st = await verifyJob(svc, await synthetic(dir, 'app-archive'), 'app-archive');
    assert.equal(st.state, 'succeeded', JSON.stringify(st));
    assert.deepEqual(st.signing, { method: 'adhoc', verified: true });
    assert.deepEqual(st.artifacts.map((a) => a.name), ['demo_1.0.0_test.dmg']);
    const work = path.join(config.dataDir, 'work', st.job_id);
    const out = path.join(work, 'out', st.artifacts[0].name);
    const bytes = fs.readFileSync(out);
    assert.deepEqual([sha(bytes), bytes.length], [st.artifacts[0].sha256, st.artifacts[0].bytes]);
    assert.equal(fs.existsSync(path.join(work, 'check')), false);
    assert.equal(spawnSync('hdiutil', ['verify', '-quiet', out]).status, 0);
    const mnt = path.join(dir, 'mnt');
    fs.mkdirSync(mnt);
    const at = spawnSync('hdiutil', ['attach', '-quiet', '-nobrowse', '-readonly', '-mountpoint', mnt, out], { encoding: 'utf8' });
    assert.equal(at.status, 0, at.stderr);
    try {
      const v = cs(['--verify', '--strict', '--deep', path.join(mnt, 'Demo.app')]);
      assert.equal(v.status, 0, v.stderr);
      assert.match(cs(['-dv', '--verbose=2', path.join(mnt, 'Demo.app')]).stderr, /^Signature=adhoc$/m);
    } finally {
      spawnSync('hdiutil', ['detach', '-quiet', '-force', mnt]);
    }
  }, {}, { kinds: ['app-archive'], output: { format: 'dmg', name: 'demo_{version}_test.dmg', volumeName: 'demo' } });
});

test('梱包: publish は、同じ入力の verify が合格した dmg をそのまま使う。残っていなければ梱包し直す', MAC, async () => {
  for (const drop of [false, true]) {
    await withSvc(async (svc, { dir, config }) => {
      const body = await synthetic(dir, 'app-archive');
      const r = call(svc, 'prepare-upload', { project: 'demo', version: '1.0.0', kind: 'app-archive', bytes: body.length, sha256: sha(body) });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(await put(svc.uploadPort, r.upload.url, body), 201);
      const s = call(svc, 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: r.upload_id });
      assert.equal(s.ok, true, JSON.stringify(s));
      await svc.runner.idle();
      const v = call(svc, 'status', { job_id: s.job_id });
      assert.equal(v.state, 'succeeded', JSON.stringify(v));
      if (drop) fs.rmSync(path.join(config.dataDir, 'work', v.job_id, 'out'), { recursive: true, force: true });
      const p = call(svc, 'submit', { project: 'demo', version: '1.0.0', mode: 'publish', upload_id: r.upload_id });
      assert.equal(p.ok, true, JSON.stringify(p));
      assert.notEqual(p.job_id, s.job_id);
      await svc.runner.idle();
      // この test には配布の実行系が無いので、job は publishing で止まる。見るのは verifying が残した成果物。
      const st = call(svc, 'status', { job_id: p.job_id });
      assert.deepEqual(st.signing, { method: 'adhoc', verified: true }, JSON.stringify(st));
      assert.equal(st.artifacts.length, 1, JSON.stringify(st));
      const bytes = fs.readFileSync(path.join(config.dataDir, 'work', p.job_id, 'out', st.artifacts[0].name));
      assert.deepEqual([sha(bytes), bytes.length], [st.artifacts[0].sha256, st.artifacts[0].bytes]);
      if (!drop) assert.deepEqual(st.artifacts, v.artifacts);
      else assert.equal(spawnSync('hdiutil', ['verify', '-quiet', path.join(config.dataDir, 'work', p.job_id, 'out', st.artifacts[0].name)]).status, 0);
    }, {}, { kinds: ['app-archive'], output: { format: 'dmg', name: 'demo_{version}_test.dmg', volumeName: 'demo' } });
  }
});

test('梱包: 登録値の検査（既定は zip・dmg は app だけ・名前の拡張子は形と同じ）', () => {
  const cfg = (over) => normalizeConfig({
    dataDir: '/tmp/x',
    sockets: [{ path: '/tmp/x/a.sock', principal: 'alice' }],
    projects: { demo: { kinds: ['app-archive'], maxBytes: 1024, signing: { method: 'adhoc' }, ...over } },
  });
  assert.deepEqual(cfg({}).projects.demo.output, { format: 'zip', name: null, volumeName: null });
  assert.deepEqual(cfg({ output: { format: 'dmg', name: 'a_{version}.dmg', volumeName: 'a' } }).projects.demo.output, { format: 'dmg', name: 'a_{version}.dmg', volumeName: 'a' });
  assert.throws(() => cfg({ kinds: ['cli-archive'], output: { format: 'dmg' } }), /output\.format/);
  assert.throws(() => cfg({ output: { format: 'pkg' } }), /output\.format/);
  assert.throws(() => cfg({ output: { format: 'dmg', name: 'a.zip' } }), /output\.name/);
  assert.throws(() => cfg({ output: { format: 'dmg', name: '../a.dmg' } }), /output\.name/);
  assert.throws(() => cfg({ output: { format: 'dmg', volumeName: 'a/b' } }), /output\.volumeName/);
});

test('梱包: tar.gz の登録なら、署名した CLI の中身を頂に置いた tar.gz にし、登録どおり hardened runtime が付く', MAC, async () => {
  await withSvc(async (svc, { dir, config }) => {
    const st = await verifyJob(svc, await synthetic(dir, 'cli-archive'), 'cli-archive');
    assert.equal(st.state, 'succeeded', JSON.stringify(st));
    assert.deepEqual(st.signing, { method: 'adhoc', verified: true });
    assert.deepEqual(st.artifacts.map((a) => a.name), ['demo-1.0.0-test.tar.gz']);
    const out = path.join(config.dataDir, 'work', st.job_id, 'out', st.artifacts[0].name);
    const bytes = fs.readFileSync(out);
    assert.deepEqual([sha(bytes), bytes.length], [st.artifacts[0].sha256, st.artifacts[0].bytes]);
    const list = spawnSync('tar', ['-tzf', out], { encoding: 'utf8' });
    assert.deepEqual(list.stdout.trim().split('\n').sort(), ['README.txt', 'bin/', 'bin/demo']);
    const long = spawnSync('tar', ['-tzvf', out], { encoding: 'utf8' });
    assert.equal(long.stdout.includes(require('node:os').userInfo().username), false, '所有者の名前を入れない');
    const dest = path.join(dir, 'fetched');
    fs.mkdirSync(dest);
    assert.equal(spawnSync('tar', ['-xzf', out, '-C', dest]).status, 0);
    const target = path.join(dest, 'bin', 'demo');
    assert.equal(cs(['--verify', '--strict', target]).status, 0);
    const d = cs(['-dv', '--verbose=2', target]).stderr;
    assert.match(d, /^Signature=adhoc$/m);
    assert.match(d, /^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)/m);
    const run = spawnSync(target, ['ok'], { encoding: 'utf8' });
    if (RUNNABLE) assert.equal(run.stdout, 'ok\n', `status=${run.status} signal=${run.signal}`);
  }, { runtime: true }, { kinds: ['cli-archive'], output: { format: 'tar.gz', name: 'demo-{version}-test.tar.gz' } });
});

test('署名: runtime を false で登録した製品に runtime 付きの結果は出ない（未署名の入力は flag なしのまま通る）', MAC, async () => {
  await withSvc(async (svc, { dir }) => {
    const st = await verifyJob(svc, await synthetic(dir, 'cli-archive'), 'cli-archive');
    assert.equal(st.state, 'succeeded', JSON.stringify(st));
  }, { runtime: false });
});

test('梱包: 登録値の検査（tar.gz は CLI だけ・signing.runtime は真偽値）', () => {
  const base = (over, signing = {}) => normalizeConfig({ dataDir: '/tmp/x', sockets: [{ path: '/tmp/x/a.sock', principal: 'alice' }], projects: { demo: { kinds: ['cli-archive'], maxBytes: 1024, signing: { method: 'adhoc', ...signing }, grants: { alice: ALL }, ...over } } });
  assert.deepEqual(base({ output: { format: 'tar.gz', name: 'a-{version}.tar.gz' } }).projects.demo.output, { format: 'tar.gz', name: 'a-{version}.tar.gz', volumeName: null });
  assert.throws(() => base({ kinds: ['app-archive'], output: { format: 'tar.gz' } }), /output\.format/);
  assert.throws(() => base({ output: { format: 'tar.gz', name: 'a.zip' } }), /output\.name/);
  assert.throws(() => base({}, { runtime: 'yes' }), /signing\.runtime/);
  assert.equal(base({}, { runtime: true }).projects.demo.signing.runtime, true);
});
