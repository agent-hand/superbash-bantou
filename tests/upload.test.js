'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { inspectZip, packApp } = require('../tools/macbuild/src/lib/app-zip.ts');
const { parseListen, positiveInteger } = require('../tools/macbuild/src/lib/upload.ts');
const { UsageError } = require('../tools/macbuild/src/lib/errors.ts');
const { makeTmp, rmTmp, cleanEnv, runCli } = require('./helpers/env');
const { zipBytes, startCli } = require('./helpers/app-release');
const mac = { skip: process.platform !== 'darwin', timeout: 20_000 };

function send(url, { method = 'POST', body = zipBytes(), headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8'); res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
    });
    req.on('error', reject); req.end(body);
  });
}

function setup(t, args = []) {
  const work = makeTmp('upload-test-');
  // node 以外の道具は無い。upload は codesign/gh を要求しない。
  const env = cleanEnv(work, { TMPDIR: work, PATH: path.dirname(process.execPath) });
  const defaults = args.includes('--ttl') ? [] : ['--ttl', '3'];
  const cli = startCli(['upload', ...defaults, ...args], { env, cwd: work });
  t.after(async () => {
    if (cli.child.exitCode === null && cli.child.signalCode === null) cli.child.kill('SIGTERM');
    await cli.done;
    rmTmp(work);
  });
  return { work, env, cli };
}

test('upload: listen・advertise・正の整数の境界', () => {
  assert.deepEqual(parseListen(), { host: '127.0.0.1', port: 0, publicHost: '127.0.0.1' });
  assert.equal(parseListen('0.0.0.0:0', 'mac.example.invalid').publicHost, 'mac.example.invalid');
  assert.equal(parseListen('[::]:0', '::1').publicHost, '[::1]');
  for (const [listen, advertise] of [
    ['0.0.0.0:0'], ['[::]:0'], ['host:65536'], ['::1:0'], ['host:-1'],
    ['host:0', 'https://host'], ['host:0', 'host/path'], ['host:0', 'host:80'], ['host:0', '0.0.0.0'],
  ]) assert.throws(() => parseListen(listen, advertise), UsageError);
  assert.equal(positiveInteger(undefined, 3600, 'ttl'), 3600);
  assert.equal(positiveInteger('1', 0, 'ttl'), 1);
  for (const n of ['0', '-1', '1.5', '', '9007199254740992']) assert.throws(() => positiveInteger(n, 1, 'ttl'), UsageError);
});

test('zip: traversal・絶対 path・symlink・複数 app・暗号・zip64・CRC を拒否', async (t) => {
  const work = makeTmp(); t.after(() => rmTmp(work));
  const file = path.join(work, 'input.zip');
  const bad = [
    [{ name: '../Fake.app/a' }], [{ name: 'Fake.app/../a' }], [{ name: 'Fake.app/./a' }],
    [{ name: '/Fake.app/a' }], [{ name: 'C:/Fake.app/a' }], [{ name: 'Fake.app\\a' }],
    [{ name: 'Fake.app//a' }], [{ name: 'Fake.app/link', data: '../../outside', mode: 0o120777 }],
    [{ name: 'a.dmg' }], [{ name: 'Fake.app/a' }, { name: 'Other.app/b' }],
    [{ name: 'Fake.app/a', flags: 1 }], [{ name: 'Fake.app/a', method: 12 }],
    [{ name: 'Fake.app/a' }, { name: 'Fake.app/a/b' }],
    [{ name: 'Fake.app/A' }, { name: 'Fake.app/a' }],
    // 特殊 file（fifo・文字 device・block device・socket）
    [{ name: 'Fake.app/fifo', mode: 0o010644 }], [{ name: 'Fake.app/chr', mode: 0o020644 }],
    [{ name: 'Fake.app/blk', mode: 0o060644 }], [{ name: 'Fake.app/sock', mode: 0o140644 }],
  ];
  for (const entries of bad) {
    fs.writeFileSync(file, zipBytes(entries));
    await assert.rejects(inspectZip(file), UsageError, JSON.stringify(entries));
  }
  const zip64 = zipBytes(); zip64.writeUInt16LE(65535, zip64.length - 12);
  fs.writeFileSync(file, zip64); await assert.rejects(inspectZip(file), UsageError);
  const crc = zipBytes(); crc[30 + crc.readUInt16LE(26)] ^= 1;
  fs.writeFileSync(file, crc); await assert.rejects(inspectZip(file), UsageError);
  fs.writeFileSync(file, zipBytes()); await assert.rejects(inspectZip(file, { maxBytes: 1 }), UsageError);
});

test('zip: 切断・local 不一致・central 範囲・Unicode 重複・dir の内容を拒否', async (t) => {
  const work = makeTmp(); t.after(() => rmTmp(work));
  const file = path.join(work, 'invalid.zip');
  const cases = [];
  const valid = zipBytes();
  cases.push(['終端の切断', valid.subarray(0, valid.length - 1)]);
  const wrongName = Buffer.from(valid); wrongName[30] ^= 1;
  cases.push(['local の名前', wrongName]);
  const wrongSize = Buffer.from(valid); wrongSize.writeUInt32LE(0, 22);
  cases.push(['local の展開後サイズ', wrongSize]);
  const wrongMethod = Buffer.from(valid); wrongMethod.writeUInt16LE(8, 8);
  cases.push(['local の圧縮方式', wrongMethod]);
  const wrongCentral = Buffer.from(valid);
  wrongCentral.writeUInt32LE(0, wrongCentral.length - 6);
  cases.push(['central の位置', wrongCentral]);
  cases.push(['Unicode の正規化後の重複', zipBytes([
    { name: 'Fake.app/\u00e9' }, { name: 'Fake.app/e\u0301' },
  ])]);
  cases.push(['dir の内容', zipBytes([{ name: 'Fake.app/', data: 'x' }])]);
  for (const [label, bytes] of cases) {
    fs.writeFileSync(file, bytes);
    await assert.rejects(inspectZip(file), UsageError, label);
  }
});

test('zip: store を展開し deflate で戻す。Mach-O と実行権限を保持', async (t) => {
  const work = makeTmp(); t.after(() => rmTmp(work));
  const input = path.join(work, 'input.zip'), output = path.join(work, 'output.zip');
  const destination = path.join(work, 'extracted'); fs.mkdirSync(destination);
  fs.writeFileSync(input, zipBytes());
  const archive = await inspectZip(input, { destination });
  const executable = path.join(destination, archive.root, 'Contents', 'MacOS', 'main');
  assert.equal(fs.statSync(executable).mode & 0o777, 0o755);
  await packApp(path.join(destination, archive.root), output);
  const second = path.join(work, 'second'); fs.mkdirSync(second);
  await inspectZip(output, { destination: second });
  assert.deepEqual(fs.readFileSync(path.join(second, archive.root, 'Contents', 'MacOS', 'main')), fs.readFileSync(executable));
  assert.equal(fs.statSync(path.join(second, archive.root, 'Contents', 'MacOS', 'main')).mode & 0o777, 0o755);
});

test('upload: 先に URL/キーを案内、POST は一度だけ、GET/キー認証は不可、TTL で削除', mac, async (t) => {
  const { work, cli } = setup(t);
  const { url, key } = await cli.announced();
  const token = new URL(url).pathname.slice(1);
  assert.match(token, /^[0-9a-f]{64}$/); assert.match(key, /^[0-9a-f]{32}$/);
  assert.equal(cli.output().stdout, '');
  const dir = path.join(work, 'superbash-bantou-upload', 'keys', key);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'))).state, 'pending');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'meta.json')).mode & 0o777, 0o600);
  assert.equal((await send(url, { method: 'GET', body: '' })).status, 405);
  const keyUrl = new URL(url); keyUrl.pathname = '/' + key;
  assert.equal((await send(keyUrl)).status, 404);
  assert.equal((await send(url + '?x=1')).status, 404);
  assert.equal((await send(url)).status, 201);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json')));
  assert.deepEqual(Object.keys(meta).sort(), ['expiresAt', 'state']); assert.equal(meta.state, 'ready');
  assert.equal(fs.statSync(path.join(dir, 'payload.zip')).mode & 0o777, 0o600);
  assert.equal((await send(url)).status, 409);
  assert.equal((await send(url, { method: 'GET', body: '' })).status, 405);
  const r = await cli.done;
  assert.equal(r.status, 0); assert.equal(r.json.ok, true); assert.equal(r.json.received, true);
  assert.equal(r.json.uploadKey, key); assert.ok(r.json.uploadUrl.endsWith('/<upload-token>'));
  assert.ok(!r.stdout.includes(token));
  assert.equal(r.stderr.split(token).length - 1, 1);
  assert.equal(fs.existsSync(dir), false);
});

test('upload: 未受信の TTL は終了 1/upload-timeout、保存情報も削除', mac, async (t) => {
  const { work, cli } = setup(t, ['--ttl', '1']);
  const { key } = await cli.announced();
  const r = await cli.done;
  assert.equal(r.status, 1); assert.equal(r.json.error, 'upload-timeout');
  assert.equal(r.json.received, false);
  assert.equal(fs.existsSync(path.join(work, 'superbash-bantou-upload', 'keys', key)), false);
});

test('upload: zip の形は終了 2、宣言サイズ超過は終了 1、token は失敗出力に出ない', mac, async (t) => {
  for (const tooLarge of [false, true]) {
    const { cli } = setup(t, tooLarge ? ['--max-bytes', '1'] : []);
    const { url } = await cli.announced();
    const response = await send(url, tooLarge
      ? { body: 'xx', headers: { 'Content-Length': '2' } }
      : { body: zipBytes([{ name: '../bad.app/a' }]) });
    assert.equal(response.status, tooLarge ? 413 : 400);
    const r = await cli.done;
    assert.equal(r.status, tooLarge ? 1 : 2);
    assert.equal(r.json.error, tooLarge ? 'upload-too-large' : 'upload-invalid-zip');
    assert.ok(!r.stdout.includes(new URL(url).pathname.slice(1)));
  }
});

test('upload: wildcard の advertise 不足は受け口を開かず終了 2', mac, (t) => {
  const work = makeTmp(); t.after(() => rmTmp(work));
  const r = runCli(['upload', '--listen', '0.0.0.0:0'], { env: cleanEnv(work, { TMPDIR: work }), cwd: work });
  assert.equal(r.status, 2); assert.ok(!r.stderr.includes('macbuild: upload: '));
  assert.equal(fs.existsSync(path.join(work, 'superbash-bantou-upload')), false);
});

test('upload/release: darwin 以外では終了 4、受け口と一時保存を作らない', { skip: process.platform === 'darwin' }, (t) => {
  const work = makeTmp(); t.after(() => rmTmp(work));
  for (const args of [['upload'], ['release', '--repo', 'example/app', '--tag', 'v1', '--', 'a'.repeat(32)]]) {
    const r = runCli(args, { env: cleanEnv(work, { TMPDIR: work }), cwd: work });
    assert.equal(r.status, 4); assert.ok(!r.stderr.includes('macbuild: upload: '));
  }
  assert.equal(fs.existsSync(path.join(work, 'superbash-bantou-upload')), false);
});
