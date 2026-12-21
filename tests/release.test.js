'use strict';
// 実在の署名 identity・GitHub repo・認証は使わない。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { inspectZip } = require('../tools/macbuild/src/lib/app-zip.ts');
const { artifactUrl } = require('../tools/macbuild/src/lib/download.ts');
const { signApp } = require('../tools/macbuild/src/lib/sign-app.ts');
const { UsageError } = require('../tools/macbuild/src/lib/errors.ts');
const { makeTmp, rmTmp } = require('./helpers/env');
const { zipBytes, startCli, fakeEnv, records, FAKE } = require('./helpers/app-release');
const mac = { skip: process.platform !== 'darwin', timeout: 30_000 };
const KEY = 'a'.repeat(32);

function setup(t, extra = {}) {
  const work = makeTmp('release-test-');
  t.after(() => rmTmp(work));
  const env = fakeEnv(work, extra);
  const dir = path.join(work, 'superbash-bantou-upload', 'keys', KEY);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const meta = (state = 'ready', expiresAt = Date.now() + 60_000) => {
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ state, expiresAt }), { mode: 0o600 });
  };
  meta();
  fs.writeFileSync(path.join(dir, 'payload.zip'), zipBytes(), { mode: 0o600 });
  const run = (args = [], source = KEY, more = {}) => startCli([
    'release', '--repo', 'example/app', '--tag', 'v0.7.0', ...args, '--', source,
  ], { env: { ...env, ...more }, cwd: work }).done;
  return { work, env, dir, meta, run };
}

function noLeak(r, ...secrets) {
  for (const secret of secrets) {
    assert.ok(!r.stdout.includes(secret), 'stdout に秘密が無い');
    assert.ok(!r.stderr.includes(secret), 'stderr に秘密が無い');
  }
}

async function serverFor(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('release: URL は http/https だけ。userinfo・query・fragment を拒否', () => {
  assert.equal(artifactUrl('https://artifacts.example.invalid/app.zip').protocol, 'https:');
  for (const source of [
    '/tmp/app.zip', 'file:///tmp/app.zip', 'ftp://host/app.zip',
    'https://u:p@host/app.zip', 'https://host/app.zip?token=x',
    'https://host/app.zip#x', 'https://host/app.zip?', 'https://host/app.zip#',
  ]) assert.throws(() => artifactUrl(source), UsageError);
});

test('release: 中の Mach-O と bundle を深い順、外側を最後に署名。preserve と entitlements は対象別', async (t) => {
  const work = makeTmp(); t.after(() => rmTmp(work));
  const app = path.join(work, 'Fake.app');
  const nested = path.join(app, 'Contents', 'PlugIns', 'Helper.xpc');
  const binary = path.join(nested, 'Contents', 'MacOS', 'helper');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, Buffer.from('feedfacf00000000', 'hex'));
  fs.writeFileSync(path.join(app, 'resource.txt'), 'ordinary resource');
  const signed = new Map(), calls = [];
  const tool = {
    describe(target) { return { kind: signed.has(target) ? 'certificate' : target === nested ? 'certificate' : 'unsigned' }; },
    sign(target, opts) { calls.push({ target, opts }); signed.set(target, true); return { ok: true }; },
    verify(target) { assert.equal(target, app); return { ok: true }; },
  };
  const result = signApp(app, { identity: FAKE.identity, entitlements: '/fake/e.plist', noTimestamp: true, tool });
  assert.equal(result.ok, true); assert.equal(result.verified, true);
  assert.deepEqual(calls.map(c => c.target), [binary, nested, app]);
  assert.deepEqual(calls.map(c => c.opts.preserve), [false, true, false]);
  assert.deepEqual(calls.map(c => c.opts.entitlements), [undefined, undefined, '/fake/e.plist']);
  assert.ok(calls.every(c => c.opts.identity === FAKE.identity && c.opts.noTimestamp));
  const wrong = signApp(app, { identity: FAKE.identity, tool: { ...tool, describe: () => ({ kind: 'adhoc' }) } });
  assert.equal(wrong.ok, false); assert.equal(wrong.verified, false);
});

test('release: キーをローカル copy、ad-hoc で中まで署名し、gh の URL と再検査できる zip を返す', mac, async (t) => {
  const { env, dir, run } = setup(t);
  const r = await run();
  assert.equal(r.status, 0, r.stderr); assert.equal(r.json.ok, true);
  assert.equal(r.json.signing, 'adhoc'); assert.equal(r.json.verified, true);
  assert.equal(r.json.signature.kind, 'adhoc');
  assert.equal(r.json.release, 'https://release.example.invalid/from-gh');
  assert.ok(fs.existsSync(path.join(dir, 'payload.zip')), '元の upload は消さない');
  await inspectZip(r.json.asset);
  const work = path.dirname(r.json.asset);
  assert.equal(fs.existsSync(path.join(work, 'input.zip')), false);
  assert.equal(fs.existsSync(path.join(work, 'extracted')), false);
  const commands = records(env), signs = commands.filter(c => c.args.includes('--sign'));
  assert.equal(signs.length, 2);
  assert.ok(signs[0].args.at(-1).endsWith('/Contents/MacOS/main'));
  assert.ok(signs[1].args.at(-1).endsWith('/Fake.app'));
  assert.ok(signs.every(c => !c.args.includes('--deep') && !c.args.includes('--timestamp')));
  const gh = commands.find(c => c.name === 'gh');
  assert.deepEqual(gh.args, ['release', 'create', 'v0.7.0', r.json.asset, '--repo=example/app', '--title=v0.7.0', '--notes=']);
});

test('release: identity・任意 flag・秘密の環境除去。entitlements は外側だけ', mac, async (t) => {
  const secret = 'fake-gh-token-never-real';
  const { work, env, run } = setup(t, {
    MACBUILD_IDENTITY: FAKE.identity, GH_TOKEN: secret,
    APPLE_PASSWORD: FAKE.applePassword, TAURI_SIGNING_PRIVATE_KEY: 'fake-private-key',
    MACBUILD_APPLE_ID_ENV: 'CUSTOM_APPLE_ID', CUSTOM_APPLE_ID: FAKE.appleId,
  });
  fs.writeFileSync(path.join(work, 'e.plist'), '<plist/>');
  fs.writeFileSync(path.join(work, 'notes.md'), 'release notes');
  const title = 'a b;$(id) & quoted';
  const r = await run(['--entitlements', 'e.plist', '--no-timestamp', '--title', title, '--notes-file', 'notes.md', '--target', 'main', '--draft', '--prerelease']);
  assert.equal(r.status, 0, r.stderr); assert.equal(r.json.signature.kind, 'certificate');
  noLeak(r, FAKE.identity, FAKE.teamId, FAKE.applePassword, FAKE.appleId, secret);
  const commands = records(env), signs = commands.filter(c => c.args.includes('--sign'));
  assert.equal(signs.length, 2);
  assert.ok(signs.every(c => c.args.includes('--timestamp=none')));
  assert.equal(signs[0].args.includes('--entitlements'), false);
  assert.equal(signs[1].args[signs[1].args.indexOf('--entitlements') + 1], path.join(work, 'e.plist'));
  for (const command of commands) for (const key of ['APPLE_PASSWORD', 'TAURI_SIGNING_PRIVATE_KEY', 'CUSTOM_APPLE_ID']) assert.ok(!command.keys.includes(key), key);
  const gh = commands.find(c => c.name === 'gh');
  for (const arg of ['--title=' + title, '--notes-file=' + path.join(work, 'notes.md'), '--target=main', '--draft', '--prerelease']) assert.ok(gh.args.includes(arg), arg);
});

test('release: 不明・未受信・期限切れ・不正キーは待たず終了 2、署名や gh は起動しない', mac, async (t) => {
  const { env, meta, run } = setup(t);
  for (const source of ['b'.repeat(32), '../payload.zip', '/tmp/app.zip']) {
    const r = await run([], source); assert.equal(r.status, 2, r.stderr);
  }
  for (const [state, expiresAt] of [['pending', Date.now() + 60_000], ['ready', Date.now() - 1]]) {
    meta(state, expiresAt);
    const r = await run(); assert.equal(r.status, 2, r.stderr);
  }
  assert.deepEqual(records(env), []);
});

test('release: 署名・検証・中の署名種別の失敗では gh を起動しない', mac, async (t) => {
  for (const flag of ['FAKE_SIGN_FAIL', 'FAKE_VERIFY_FAIL', 'FAKE_WRONG_KIND']) {
    const { env, run } = setup(t, { MACBUILD_IDENTITY: FAKE.identity, [flag]: '1' });
    const r = await run();
    assert.equal(r.status, 1, r.stderr); assert.equal(r.json.verified, false);
    assert.equal(r.json.asset, null); noLeak(r, FAKE.identity, FAKE.teamId);
    assert.ok(!records(env).some(c => c.name === 'gh'));
  }
});

test('release: gh 失敗でも完成 zip を残す。URL が無ければ組み立てず null', mac, async (t) => {
  for (const fail of [true, false]) {
    const secret = 'fake-gh-token-never-real';
    const { run } = setup(t, { GH_TOKEN: secret, ...(fail ? { FAKE_GH_FAIL: '1' } : { FAKE_GH_NO_URL: '1' }) });
    const r = await run();
    assert.equal(r.status, fail ? 1 : 0, r.stderr);
    assert.equal(r.json.verified, true); assert.equal(r.json.release, null);
    assert.ok(fs.existsSync(r.json.asset)); await inspectZip(r.json.asset); noLeak(r, secret);
  }
});

test('release: URL 取得・redirect 拒否・サイズ制限・zip 検査。入力 URL は出力しない', mac, async (t) => {
  let requests = 0;
  const base = await serverFor(t, (req, res) => {
    requests++;
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/ok' }); res.end(); }
    else if (req.url === '/invalid') res.end(zipBytes([{ name: '../Bad.app/a' }]));
    else res.end(zipBytes());
  });
  for (const [route, args, expected] of [['/ok', [], 0], ['/redirect', [], 1], ['/ok', ['--max-bytes', '1'], 1], ['/invalid', [], 2]]) {
    const { run } = setup(t);
    const source = base + route;
    const r = await run(args, source);
    assert.equal(r.status, expected, r.stderr); noLeak(r, source);
  }
  assert.equal(requests, 4, 'redirect を追わない');
});

test('release: 実際の upload キーを参照し、TTL 後も署名済み asset を保持', mac, async (t) => {
  const { work, env, run } = setup(t);
  const upload = startCli(['upload', '--ttl', '8'], { env, cwd: work });
  t.after(async () => {
    if (upload.child.exitCode === null && upload.child.signalCode === null) upload.child.kill('SIGTERM');
    await upload.done;
  });
  const { url, key } = await upload.announced();
  const pending = await run([], key);
  assert.equal(pending.status, 2, pending.stderr);
  assert.deepEqual(records(env), [], '受信前は署名も公開もしない');
  const response = await new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST' }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end(zipBytes());
  });
  assert.equal(response, 201);
  const r = await run([], key);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.verified, true);
  const dir = path.join(work, 'superbash-bantou-upload', 'keys', key);
  assert.ok(fs.existsSync(path.join(dir, 'payload.zip')), 'release 成功では元を消さない');
  const expired = await upload.done;
  assert.equal(expired.status, 0, expired.stderr);
  assert.equal(expired.json.received, true);
  assert.equal(fs.existsSync(dir), false, 'TTL で upload の保存物を削除');
  assert.ok(fs.existsSync(r.json.asset), 'release の asset は TTL の削除対象外');
  await inspectZip(r.json.asset);
  const count = records(env).length;
  const after = await run([], key);
  assert.equal(after.status, 2, after.stderr);
  assert.equal(records(env).length, count, '期限切れ後は署名も公開もしない');
  noLeak(r, url, new URL(url).pathname.slice(1));
});

test('release: 必須・任意引数の不正と依存コマンド欠落は副作用の前に失敗', mac, async (t) => {
  const { work, env, run } = setup(t);
  for (const args of [['--notes-file', 'missing.md'], ['--entitlements', 'missing.plist'], ['--max-bytes', '0'], ['--target', '-bad']]) {
    const r = await run(args); assert.equal(r.status, 2, r.stderr);
  }
  assert.deepEqual(records(env), []);
  for (const missing of ['gh', 'codesign']) {
    const file = path.join(work, 'bin', missing), saved = fs.readFileSync(file);
    fs.unlinkSync(file);
    try { const r = await run(); assert.equal(r.status, 4, r.stderr); }
    finally { fs.writeFileSync(file, saved, { mode: 0o755 }); }
  }
  assert.deepEqual(records(env), []);
});
