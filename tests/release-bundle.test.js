'use strict';
// 複数の app を入れた dmg と、Tauri updater の更新アセット（tar.gz・.sig・manifest）。合成の app と合成の鍵だけを使う。

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');

const { makeTmp, rmTmp } = require('./helpers/env');
const { start } = require('../service/src/app.ts');
const { normalizeConfig, ConfigError } = require('../service/src/config.ts');
const { createExecutors } = require('../service/src/executors.ts');
const { publicKeyText, verifyFile } = require('../service/src/minisign.ts');
const { createPublishers } = require('../service/src/publishers.ts');
const { packApp } = require('../tools/macbuild/src/lib/app-zip.ts');

const MAC = { skip: process.platform !== 'darwin' };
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

/** 合成の更新用の鍵（暗号化なしの minisign の形）。 */
function updaterKey(dir) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pk = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const keyId = crypto.randomBytes(8);
  const raw = Buffer.concat([Buffer.from('Ed'), Buffer.alloc(2), Buffer.alloc(2), Buffer.alloc(48), keyId, seed, pk, Buffer.alloc(32)]);
  const keyFile = path.join(dir, 'updater.key');
  fs.writeFileSync(keyFile, ['untrusted comment: synthetic', raw.toString('base64'), ''].join('\n'), { mode: 0o600 });
  return { keyFile, publicKey: publicKeyText({ keyId, publicKey: pk }) };
}

function makeApp(dir, name, id) {
  const root = path.join(dir, name);
  const bin = path.join(root, 'Contents', 'MacOS', 'demo');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const src = path.join(dir, 'demo.c');
  fs.writeFileSync(src, 'int puts(const char*);int main(int c,char**v){puts(c>1?v[1]:"");return 0;}\n');
  if (spawnSync('cc', ['-o', bin, src], { encoding: 'utf8' }).status !== 0) fs.copyFileSync('/bin/echo', bin);
  fs.rmSync(src);
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(path.join(root, 'Contents', 'Info.plist'), ['<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>demo</string><key>CFBundleIdentifier</key><string>' + id + '</string><key>CFBundleName</key><string>Demo</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>', ''].join('\n'));
  return root;
}

const output = (key, over = {}) => ({
  format: 'dmg', name: 'Demo-{version}.dmg', apps: ['Demo.app', 'DemoCenter.app'],
  updater: { archive: 'Demo.app.tar.gz', manifest: 'latest.json', target: 'darwin-aarch64', url: 'https://dist.example.invalid/v{version}/Demo.app.tar.gz', keyFile: key.keyFile, publicKey: key.publicKey },
  ...over,
});

async function withSvc(fn) {
  const dir = makeTmp('rbd-');
  const key = updaterKey(dir);
  const config = normalizeConfig({
    dataDir: path.join(dir, 'data'),
    sockets: [{ path: path.join(dir, 'a.sock'), principal: 'alice' }],
    upload: { listen: { host: '127.0.0.1', port: 0 }, publicBase: 'https://upload.example.invalid', ttlSeconds: 600 },
    projects: { demo: { kinds: ['app-archive'], maxBytes: 8 << 20, signing: { method: 'adhoc' }, output: output(key), grants: { alice: ['upload', 'verify', 'publish'] }, distribution: { channel: 'verification', visibility: 'private' } } },
  });
  const svc = await start(config, { executors: createExecutors({ config }) });
  try {
    return await fn(svc, { dir, config, key });
  } finally {
    await svc.close();
    rmTmp(dir);
  }
}

async function verifyJob(svc, body) {
  const r = call(svc, 'prepare-upload', { project: 'demo', version: '1.0.0', kind: 'app-archive', bytes: body.length, sha256: sha(body) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await put(svc.uploadPort, r.upload.url, body), 201);
  const s = call(svc, 'submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: r.upload_id });
  assert.equal(s.ok, true, JSON.stringify(s));
  await svc.runner.idle();
  return call(svc, 'status', { job_id: s.job_id });
}

test('梱包: 2 つの app の dmg と、主 app だけの更新アセット（tar.gz・.sig・manifest）を出す', MAC, async () => {
  await withSvc(async (svc, { dir, config, key }) => {
    const zip = path.join(dir, 'in.zip');
    await packApp([makeApp(dir, 'Demo.app', 'invalid.example.demo'), makeApp(dir, 'DemoCenter.app', 'invalid.example.center')], zip);
    const st = await verifyJob(svc, fs.readFileSync(zip));
    assert.equal(st.state, 'succeeded', JSON.stringify(st));
    assert.deepEqual(st.artifacts.map((a) => a.name), ['Demo-1.0.0.dmg', 'Demo.app.tar.gz', 'Demo.app.tar.gz.sig', 'latest.json']);
    const out = (n) => path.join(config.dataDir, 'work', st.job_id, 'out', n);
    for (const a of st.artifacts) assert.deepEqual([sha(fs.readFileSync(out(a.name))), fs.statSync(out(a.name)).size], [a.sha256, a.bytes]);
    // 更新アセット: 主 app だけ・署名が公開鍵で通る・manifest の signature は .sig と同じ
    const list = spawnSync('tar', ['-tzf', out('Demo.app.tar.gz')], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    assert.ok(list.length > 0 && list.every((n) => n === 'Demo.app/' || n.startsWith('Demo.app/')), list.join(','));
    const sig = fs.readFileSync(out('Demo.app.tar.gz.sig'), 'utf8');
    assert.match(verifyFile(out('Demo.app.tar.gz'), sig, key.publicKey).trustedComment, /file:Demo\.app\.tar\.gz$/);
    const m = JSON.parse(fs.readFileSync(out('latest.json'), 'utf8'));
    assert.equal(m.version, '1.0.0');
    assert.deepEqual(m.platforms, { 'darwin-aarch64': { signature: sig, url: 'https://dist.example.invalid/v1.0.0/Demo.app.tar.gz' } });
    assert.ok(!Number.isNaN(Date.parse(m.pub_date)));
    // dmg: 2 つの app と /Applications へのリンク。どちらの app も署名が通る
    const mnt = path.join(dir, 'mnt');
    fs.mkdirSync(mnt);
    const at = spawnSync('hdiutil', ['attach', '-quiet', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt, out('Demo-1.0.0.dmg')], { encoding: 'utf8' });
    assert.equal(at.status, 0, at.stderr);
    try {
      assert.deepEqual(fs.readdirSync(mnt).filter((n) => !n.startsWith('.')).sort(), ['Applications', 'Demo.app', 'DemoCenter.app']);
      assert.equal(fs.readlinkSync(path.join(mnt, 'Applications')), '/Applications');
      for (const app of ['Demo.app', 'DemoCenter.app']) {
        const v = spawnSync('codesign', ['--verify', '--strict', '--deep', path.join(mnt, app)], { encoding: 'utf8' });
        assert.equal(v.status, 0, v.stderr);
      }
    } finally {
      spawnSync('hdiutil', ['detach', '-quiet', '-force', mnt]);
    }
  });
});

test('梱包: 頂の app が登録と違う入力は archive-invalid で止める', MAC, async () => {
  await withSvc(async (svc, { dir }) => {
    const zip = path.join(dir, 'in.zip');
    await packApp([makeApp(dir, 'Demo.app', 'invalid.example.demo'), makeApp(dir, 'Other.app', 'invalid.example.other')], zip);
    const st = await verifyJob(svc, fs.readFileSync(zip));
    assert.deepEqual([st.state, st.error_code], ['failed', 'archive-invalid'], JSON.stringify(st));
    assert.deepEqual(st.artifacts, []);
  });
});

test('梱包: 登録値の検査（apps・updater は dmg だけ。鍵は絶対 path。url は https）', () => {
  const dir = makeTmp('rbc-');
  try {
    const key = updaterKey(dir);
    const make = (out) => normalizeConfig({ dataDir: dir, sockets: [{ path: path.join(dir, 'a.sock'), principal: 'alice' }], projects: { demo: { kinds: ['app-archive'], maxBytes: 1024, signing: { method: 'adhoc' }, output: out } } });
    const ok = make(output(key)).projects.demo.output;
    assert.deepEqual(ok.apps, ['Demo.app', 'DemoCenter.app']);
    assert.equal(ok.updater.passwordFile, null);
    const u = output(key).updater;
    for (const out of [
      output(key, { format: 'zip', name: 'Demo-{version}.zip' }),
      output(key, { apps: ['Demo.app'] }),
      output(key, { apps: ['Demo.app', 'demo.app'] }),
      output(key, { apps: ['Demo.app', '../x.app'] }),
      output(key, { updater: { ...u, keyFile: 'relative.key' } }),
      output(key, { updater: { ...u, url: 'http://dist.example.invalid/x' } }),
      output(key, { updater: { ...u, url: 'https://dist.example.invalid/v{version}/Other.app.tar.gz' } }),
      output(key, { updater: { ...u, archive: 'Demo.zip' } }),
      output(key, { updater: { ...u, publicKey: 'not base64!' } }),
    ]) assert.throws(() => make(out), ConfigError, JSON.stringify(out));
  } finally {
    rmTmp(dir);
  }
});

test('公開: 複数の成果物を順に 1 回ずつ置き、全部を取り直して照合する。Cask は先頭（dmg）の hash', async () => {
  const dir = makeTmp('rbp-');
  try {
    const files = { 'Demo-1.2.3.dmg': 'dmg', 'Demo.app.tar.gz': 'tgz', 'Demo.app.tar.gz.sig': 'sig', 'latest.json': '{}' };
    const artifacts = Object.entries(files).map(([name, s]) => {
      fs.writeFileSync(path.join(dir, name), s);
      return { name, sha256: sha(Buffer.from(s)), bytes: Buffer.byteLength(s) };
    });
    const job = { version: '1.2.3', mode: 'publish', artifacts, distribution: null };
    const rel = { exists: false, prerelease: true, assets: {} };
    const log = [];
    const fetched = [];
    const casks = {};
    const backend = {
      getRelease: async () => (rel.exists ? { draft: false, prerelease: rel.prerelease, assets: Object.entries(rel.assets).map(([name, s]) => ({ name, sha: s, url: 'https://dist.example.invalid/' + name })) } : null),
      createRelease: async (r, t, o) => { rel.exists = true; rel.prerelease = o.prerelease; },
      uploadAsset: async (r, t, file) => { log.push(path.basename(file)); rel.assets[path.basename(file)] = sha(fs.readFileSync(file)); },
      assetSha256: async (r, t, a) => a.sha,
      fetchSha256: async (r, t, name) => { fetched.push(name); return rel.corrupt === name ? 'x'.repeat(64) : rel.assets[name] ?? null; },
      getFile: async (r, b, p) => (casks[p] === undefined ? null : { sha: 'x', content: casks[p] }),
      putFile: async (r, b, p, content) => { casks[p] = content; },
    };
    const project = { distribution: { channel: 'verification', release: { repo: 'acme/demo', tag: 'v{version}-verify' }, cask: { repo: 'acme/homebrew-tap', branch: 'verification', path: 'Casks/demo.rb', template: 'version "{{version}}"\nsha256 "{{sha256}}"\nurl "{{url}}"\n' } } };
    const merge = (p) => {
      if (p && p.distribution) job.distribution = { ...(job.distribution ?? {}), ...p.distribution, reconciled: { ...(job.distribution?.reconciled ?? {}), ...(p.distribution.reconciled ?? {}) } };
    };
    const ex = createPublishers({ backend, locate: (ctx, n) => path.join(dir, n) });
    const run = async (stage) => merge(await ex[stage]({ job: structuredClone(job), projectId: 'demo', project, save: merge, signal: new AbortController().signal }));
    await run('publishing');
    assert.deepEqual(log, Object.keys(files));
    assert.deepEqual(job.distribution.urls, Object.keys(files).map((n) => 'https://dist.example.invalid/' + n));
    await run('published');
    assert.deepEqual([...fetched].sort(), Object.keys(files).sort());
    assert.equal(casks['Casks/demo.rb'], 'version "1.2.3"\nsha256 "' + artifacts[0].sha256 + '"\nurl "https://dist.example.invalid/Demo-1.2.3.dmg"\n');
    assert.deepEqual(job.distribution.reconciled, { release: 'present', assets: 'match', cask: 'match', fetch: 'match' });
    await run('publishing');
    assert.equal(log.length, 4);
    // 更新アセットの 1 つでも取り直した hash が違えば止まる
    rel.corrupt = 'latest.json';
    await assert.rejects(run('published'), (e) => e.code === 'fetch-verify-failed');
  } finally {
    rmTmp(dir);
  }
});
