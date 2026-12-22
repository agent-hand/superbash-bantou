'use strict';
// 署名専用の keychain（#20）: 合成の証明書を一時の file 型 keychain に入れ、helper で解錠して署名し、指紋を照合し、施錠する。
// keychain は一時の HOME の下だけで扱う（手元の検索先・login keychain には触れない）。実物の経路は mac でだけ走る。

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
const { createExecutors, matchingIdentities } = require('../service/src/executors.ts');
const { inspectZip, packApp } = require('../tools/macbuild/src/lib/app-zip.ts');
const codesign = require('../tools/macbuild/src/lib/codesign.ts');

const MAC = { skip: process.platform !== 'darwin' };
const ALL = ['upload', 'verify', 'publish'];
const ROOT = path.resolve(__dirname, '..');
const sha = (b, algo = 'sha256') => crypto.createHash(algo).update(b).digest('hex');
const envOf = (home) => ({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, LANG: 'C' });
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, ...opts });
function must(r, what) {
  assert.equal(r.status, 0, `${what}: ${r.stderr || r.error}`);
  return r;
}

// ---- 単体（どの OS でも走る）

test('keychain: find-identity の Matching の節だけを数える（自己署名は Valid に出ない）', () => {
  const a = 'A'.repeat(40);
  const b = 'B'.repeat(40);
  const text = `\nPolicy: Code Signing\n  Matching identities\n  1) ${a} "x signing" (CSSMERR_TP_NOT_TRUSTED)\n  2) ${b} "y (z)" (CSSMERR_TP_CERT_EXPIRED)\n     2 identities found\n\n  Valid identities only\n  1) ${'C'.repeat(40)} "valid"\n     1 valid identities found\n`;
  assert.deepEqual(matchingIdentities(text), [
    { sha1: a, note: '(CSSMERR_TP_NOT_TRUSTED)' },
    { sha1: b, note: '(CSSMERR_TP_CERT_EXPIRED)' },
  ]);
  assert.deepEqual(matchingIdentities('  Matching identities\n     0 identities found\n'), []);
  assert.deepEqual(matchingIdentities(''), []);
});

test('keychain: codesign の argv は、鍵を使う時だけ --keychain を付ける', () => {
  const args = codesign.signArgs('/x/t', { identity: 'A'.repeat(40), keychain: '/k/s.keychain-db', noTimestamp: true });
  assert.equal(args[args.indexOf('--keychain') + 1], '/k/s.keychain-db');
  assert.equal(args.at(-1), '/x/t');
  assert.equal(codesign.signArgs('/x/t', { keychain: '/k/s.keychain-db' }).includes('--keychain'), false, 'ad-hoc には付けない');
  assert.equal(codesign.signArgs('/x/t', { identity: 'A'.repeat(40) }).includes('--keychain'), false);
});

test('keychain: 管理設定の signing は絶対 path の 4 項目、製品の指紋は hex だけを受ける', () => {
  const base = (signing, projectSigning = { method: 'adhoc' }) => ({
    dataDir: '/d',
    sockets: [{ path: '/d/a.sock', principal: 'alice' }],
    ...(signing === undefined ? {} : { signing }),
    projects: { demo: { kinds: ['app-archive'], maxBytes: 1024, signing: projectSigning } },
  });
  assert.equal(normalizeConfig(base()).signing, null);
  const s = { keychain: '/s/k.keychain-db', secretFile: '/s/secret', helper: '/s/helper', home: '/s/home' };
  assert.deepEqual(normalizeConfig(base(s)).signing, s);
  for (const key of Object.keys(s)) {
    assert.throws(() => normalizeConfig(base({ ...s, [key]: 'relative/x' })), ConfigError, key);
    assert.throws(() => normalizeConfig(base({ ...s, [key]: undefined })), ConfigError, key);
  }
  assert.throws(() => normalizeConfig(base('x')), ConfigError);
  const c = normalizeConfig(base(s, { method: 'self-signed', certSha1: 'ab'.repeat(20), certSha256: 'CD'.repeat(32) }));
  assert.deepEqual([c.projects.demo.signing.certSha1, c.projects.demo.signing.certSha256], ['AB'.repeat(20), 'cd'.repeat(32)]);
  for (const bad of [{ certSha1: 'zz' }, { certSha1: 'A'.repeat(41) }, { certSha256: 'A'.repeat(40) }, { certSha1: 42 }]) {
    assert.throws(() => normalizeConfig(base(s, { method: 'self-signed', ...bad })), ConfigError, JSON.stringify(bad));
  }
});

// ---- 実物（mac だけ）

let helperDir = null;
/** helper を cc で作る（1 回だけ）。 */
function helperPath() {
  if (!helperDir) {
    helperDir = makeTmp('rkc-helper-');
    must(sh('cc', ['-O2', '-o', path.join(helperDir, 'release-keychain'), path.join(ROOT, 'service', 'keychain', 'release-keychain.c'), '-framework', 'Security', '-framework', 'CoreFoundation']), 'helper の compile');
  }
  return path.join(helperDir, 'release-keychain');
}
test.after(() => {
  if (helperDir) rmTmp(helperDir);
});

/** 合成の自己署名の code 署名の証明書（p12 と指紋）。 */
function makeCert(dir, n) {
  const f = (ext) => path.join(dir, `cert${n}.${ext}`);
  const cn = `release test signing ${n}`;
  fs.writeFileSync(f('cnf'), `[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=${cn}\n[v3]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n`);
  const p12pw = crypto.randomBytes(12).toString('hex');
  fs.writeFileSync(f('pw'), `${p12pw}\n`, { mode: 0o600 });
  must(sh('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('key'), '-out', f('pem'), '-days', '2', '-config', f('cnf')]), 'openssl req');
  must(sh('/usr/bin/openssl', ['pkcs12', '-export', '-inkey', f('key'), '-in', f('pem'), '-out', f('p12'), '-passout', `file:${f('pw')}`, '-name', cn]), 'openssl pkcs12');
  const der = new crypto.X509Certificate(fs.readFileSync(f('pem'))).raw;
  return { p12: f('p12'), p12pw, sha1: sha(der, 'sha1').toUpperCase(), sha256: sha(der) };
}

/** 一時の file 型 keychain を作り、合成の identity を count 件入れ、施錠して、専用の HOME の検索先に登録する。 */
function makeKeychain(dir, count = 1) {
  const setupHome = path.join(dir, 'home.setup');
  const home = path.join(dir, 'home');
  for (const h of [setupHome, home]) fs.mkdirSync(path.join(h, 'Library', 'Preferences'), { recursive: true });
  const keychain = path.join(dir, 'signing.keychain-db');
  const secret = crypto.randomBytes(24).toString('hex');
  const secretFile = path.join(dir, 'keychain.secret');
  fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  // 秘密を argv に載せないよう、security -i の stdin で渡す。
  const si = (line, what) => must(sh('security', ['-i'], { env: envOf(setupHome), input: `${line}\n` }), what);
  si(`create-keychain -p ${secret} ${keychain}`, 'create-keychain');
  must(sh('security', ['set-keychain-settings', '-t', '600', keychain], { env: envOf(setupHome) }), 'set-keychain-settings');
  si(`unlock-keychain -p ${secret} ${keychain}`, 'unlock-keychain');
  const certs = [];
  for (let n = 0; n < count; n++) {
    const c = makeCert(dir, n);
    si(`import ${c.p12} -f pkcs12 -k ${keychain} -P ${c.p12pw} -T /usr/bin/codesign`, 'import');
    certs.push(c);
  }
  si(`set-key-partition-list -S apple-tool:,apple:,codesign: -s -k ${secret} ${keychain}`, 'set-key-partition-list');
  must(sh('security', ['lock-keychain', keychain], { env: envOf(setupHome) }), 'lock-keychain');
  must(sh('security', ['list-keychains', '-d', 'user', '-s', keychain], { env: envOf(home) }), 'list-keychains');
  return { signing: { keychain, secretFile, helper: helperPath(), home }, secret, certs, setupHome };
}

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

/** 合成の app（Demo.app）か CLI（tool/bin/demo）の zip。 */
async function synthetic(dir, kind) {
  const base = fs.mkdtempSync(path.join(dir, 'src-'));
  const root = path.join(base, kind === 'app-archive' ? 'Demo.app' : 'tool');
  const bin = kind === 'app-archive' ? path.join(root, 'Contents', 'MacOS', 'demo') : path.join(root, 'bin', 'demo');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const src = path.join(base, 'demo.c');
  fs.writeFileSync(src, 'int puts(const char*);int main(int c,char**v){puts(c>1?v[1]:"");return 0;}\n');
  if (sh('cc', ['-o', bin, src]).status !== 0) fs.copyFileSync('/bin/echo', bin);
  fs.chmodSync(bin, 0o755);
  if (kind === 'app-archive') {
    fs.writeFileSync(path.join(root, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>demo</string><key>CFBundleIdentifier</key><string>invalid.example.demo</string><key>CFBundleName</key><string>Demo</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>1.0.0</string></dict></plist>\n');
  }
  const zip = path.join(base, 'in.zip');
  await packApp(root, zip);
  return fs.readFileSync(zip);
}

/** 一時の keychain を用意し、run(管理設定の signing, 製品の signing, 種類) で verify のジョブを 1 つ通す。 */
async function withKeychain(count, fn) {
  const dir = makeTmp('rkc-');
  let kc = null;
  let n = 0;
  try {
    kc = makeKeychain(dir, count);
    const status = () => sh(kc.signing.helper, ['status', kc.signing.keychain], { env: envOf(kc.signing.home) }).stdout.trim();
    const run = async (signing, projectSigning, kind = 'app-archive') => {
      const d = path.join(dir, `svc${++n}`);
      fs.mkdirSync(d);
      const config = normalizeConfig({
        dataDir: path.join(d, 'data'),
        sockets: [{ path: path.join(d, 'a.sock'), principal: 'alice' }],
        upload: { listen: { host: '127.0.0.1', port: 0 }, publicBase: 'https://upload.example.invalid', ttlSeconds: 600 },
        ...(signing ? { signing } : {}),
        projects: { demo: { kinds: [kind], maxBytes: 8 << 20, signing: projectSigning, grants: { alice: ALL }, distribution: { channel: 'verification', visibility: 'private' } } },
      });
      const svc = await start(config, { executors: createExecutors({ config }) });
      try {
        const call = (op, args) => svc.core.handle('alice', { v: 1, op, args });
        const body = await synthetic(d, kind);
        const r = call('prepare-upload', { project: 'demo', version: '1.0.0', kind, bytes: body.length, sha256: sha(body) });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.equal(await put(svc.uploadPort, r.upload.url, body), 201);
        const s = call('submit', { project: 'demo', version: '1.0.0', mode: 'verify', upload_id: r.upload_id });
        assert.equal(s.ok, true, JSON.stringify(s));
        await svc.runner.idle();
        const st = call('status', { job_id: s.job_id });
        // 状態の出力に、keychain の場所・secret・指紋を出さない。
        const text = JSON.stringify(st);
        for (const v of [kc.signing.keychain, kc.signing.secretFile, kc.secret, ...kc.certs.map((c) => c.sha1)]) assert.equal(text.includes(v), false, 'status に秘密か場所が出ている');
        return { st, config, dir: d };
      } finally {
        await svc.close();
      }
    };
    return await fn({ dir, kc, run, status });
  } finally {
    if (kc) sh('security', ['delete-keychain', kc.signing.keychain], { env: envOf(kc.setupHome) });
    rmTmp(dir);
  }
}

const failure = (st) => [st.state, st.stage, st.error_code, st.blocker && st.blocker.step, st.blocker && st.blocker.resumable];

test('keychain: 専用の keychain を解錠して合成の証明書で署名し、leaf の指紋が登録と合い、終われば施錠されている', MAC, async () => {
  await withKeychain(1, async ({ kc, run, status }) => {
    const [c] = kc.certs;
    assert.equal(status(), 'locked');
    for (const kind of ['app-archive', 'cli-archive']) {
      const want = { method: 'self-signed', certSha1: c.sha1, certSha256: c.sha256, runtime: true, ...(kind === 'app-archive' ? { identifier: 'invalid.example.demo' } : {}) };
      const { st, config, dir } = await run(kc.signing, want, kind);
      assert.equal(st.state, 'succeeded', JSON.stringify(st));
      assert.deepEqual(st.signing, { method: 'self-signed', verified: true });
      assert.equal(status(), 'locked', '終わった後は施錠されている');
      const out = path.join(config.dataDir, 'work', st.job_id, 'out', st.artifacts[0].name);
      const dest = path.join(dir, 'fetched');
      fs.mkdirSync(dest);
      const a = await inspectZip(out, { destination: dest, layout: kind === 'app-archive' ? 'app' : 'dir' });
      const target = kind === 'app-archive' ? path.join(dest, a.root) : path.join(dest, a.root, 'bin', 'demo');
      const v = sh('codesign', ['--verify', '--strict', ...(kind === 'app-archive' ? ['--deep'] : []), target]);
      assert.equal(v.status, 0, v.stderr);
      assert.equal(codesign.leafSha256(target), c.sha256, '配る物の leaf の証明書');
      const d = sh('codesign', ['-dv', '--verbose=2', target]).stderr;
      assert.match(d, /flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)/);
      assert.doesNotMatch(d, /^Signature=adhoc$/m);
    }
  });
});

test('keychain: 解錠できない時（誤った secret・ほかの user が読める secret・管理設定なし）は止め、ad-hoc へ落とさない', MAC, async () => {
  await withKeychain(1, async ({ dir, kc, run, status }) => {
    const [c] = kc.certs;
    const want = { method: 'self-signed', certSha1: c.sha1, certSha256: c.sha256 };
    const wrong = path.join(dir, 'wrong.secret');
    fs.writeFileSync(wrong, 'wrong-secret-000', { mode: 0o600 });
    const loose = path.join(dir, 'loose.secret');
    fs.writeFileSync(loose, kc.secret, { mode: 0o600 });
    fs.chmodSync(loose, 0o644);
    for (const secretFile of [wrong, loose, path.join(dir, 'absent.secret')]) {
      const { st, config } = await run({ ...kc.signing, secretFile }, want);
      assert.deepEqual(failure(st), ['failed', 'signing', 'signing-key-unavailable', 'keychain-unlock', true], secretFile);
      assert.deepEqual(st.artifacts, []);
      assert.equal(fs.existsSync(path.join(config.dataDir, 'work', st.job_id, 'out')), false);
      assert.equal(status(), 'locked');
    }
    const none = await run(null, want);
    assert.deepEqual(failure(none.st), ['failed', 'signing', 'signing-key-unavailable', 'keychain-config', true]);
    const noPrint = await run(kc.signing, { method: 'self-signed' });
    assert.deepEqual(failure(noPrint.st), ['failed', 'signing', 'signing-key-unavailable', 'keychain-config', true]);
  });
});

test('keychain: 登録された指紋と違う identity では署名しない（SHA-1 は署名の前、SHA-256 は検証で止める）', MAC, async () => {
  await withKeychain(1, async ({ kc, run, status }) => {
    const [c] = kc.certs;
    const other = await run(kc.signing, { method: 'self-signed', certSha1: '0'.repeat(40), certSha256: c.sha256 });
    assert.deepEqual(failure(other.st), ['failed', 'signing', 'signing-key-unavailable', 'find-identity', true]);
    assert.equal(status(), 'locked', '止めた後も施錠されている');
    const leaf = await run(kc.signing, { method: 'self-signed', certSha1: c.sha1, certSha256: 'a'.repeat(64) });
    assert.deepEqual([leaf.st.state, leaf.st.stage, leaf.st.error_code], ['failed', 'verifying', 'signature-mismatch'], JSON.stringify(leaf.st));
    assert.equal(leaf.st.signing.verified, false);
    assert.deepEqual(leaf.st.artifacts, []);
    assert.equal(status(), 'locked');
  });
});

test('keychain: 専用の keychain に identity が 2 件あれば、指紋が合っていても止める', MAC, async () => {
  await withKeychain(2, async ({ kc, run, status }) => {
    const [c] = kc.certs;
    const { st } = await run(kc.signing, { method: 'self-signed', certSha1: c.sha1, certSha256: c.sha256 });
    assert.deepEqual(failure(st), ['failed', 'signing', 'signing-key-unavailable', 'find-identity', true]);
    assert.equal(status(), 'locked');
  });
});
