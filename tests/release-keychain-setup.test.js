'use strict';
// 署名専用の keychain の setup（#20）: 合成の p12 で、作成→限定の import→検査→施錠、再実行は検査だけ、相違は拒否、失敗は後始末。
// 一時の dir の中だけで扱う（手元の検索先・login keychain には触れない）。実物の経路は mac でだけ走る。

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'service', 'keychain', 'release-keychain-setup.mjs');
const MAC = { skip: process.platform !== 'darwin' ? 'mac でだけ走る' : false };
const load = () => import(pathToFileURL(SCRIPT).href);
const envOf = (home) => ({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, LANG: 'C' });
const sh = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, ...o });
const must = (r, what) => assert.equal(r.status, 0, `${what}: ${r.stderr}`);
const sha = (buf, alg) => crypto.createHash(alg).update(buf).digest('hex').toUpperCase();

/** 合成の自己署名の code 署名の証明書の p12（password は file で渡す）。 */
function makeP12(dir, name, password, { expired = false } = {}) {
  const f = (ext) => path.join(dir, `${name}.${ext}`);
  fs.writeFileSync(f('cnf'), `[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=setup test ${name}\n[v3]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n`);
  fs.writeFileSync(f('pw'), `${password}\n`, { mode: 0o600 });
  if (!expired) {
    must(sh('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('key'), '-out', f('pem'), '-days', '2', '-config', f('cnf')]), 'openssl req');
  } else {
    // 有効期間が過去の証明書。req の -days は負の値で期限切れにならないので、ca の -startdate / -enddate で自己署名する。
    must(sh('/usr/bin/openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('key'), '-out', f('csr'), '-config', f('cnf')]), 'openssl req -new');
    fs.writeFileSync(f('ca'), `[ca]\ndefault_ca=c\n[c]\ndatabase=${f('idx')}\nnew_certs_dir=${dir}\nserial=${f('ser')}\ndefault_md=sha256\npolicy=pol\nx509_extensions=v3\n[pol]\ncommonName=supplied\n[v3]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n`);
    fs.writeFileSync(f('idx'), '');
    fs.writeFileSync(f('ser'), '01\n');
    must(sh('/usr/bin/openssl', ['ca', '-batch', '-selfsign', '-notext', '-config', f('ca'), '-keyfile', f('key'), '-in', f('csr'), '-out', f('pem'), '-startdate', '20200101000000Z', '-enddate', '20200102000000Z']), 'openssl ca');
  }
  must(sh('/usr/bin/openssl', ['pkcs12', '-export', '-inkey', f('key'), '-in', f('pem'), '-out', f('p12'), '-passout', `file:${f('pw')}`, '-name', `setup test ${name}`]), 'openssl pkcs12');
  const der = new crypto.X509Certificate(fs.readFileSync(f('pem'))).raw;
  return { p12: fs.readFileSync(f('p12')), password, certSha1: sha(der, 'sha1'), certSha256: sha(der, 'sha256') };
}

async function withFixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rks-'));
  try {
    const helper = path.join(dir, 'release-keychain');
    must(sh('cc', ['-O2', '-o', helper, path.join(ROOT, 'service', 'keychain', 'release-keychain.c'), '-framework', 'Security', '-framework', 'CoreFoundation']), 'helper の compile');
    const params = (c, sub = 'signing') => ({ user: os.userInfo().username, signingDir: path.join(dir, sub), helper, certSha1: c.certSha1, certSha256: c.certSha256 });
    await fn({ dir, helper, params, mod: await load() });
  } finally {
    for (const f of fs.readdirSync(dir, { recursive: true })) {
      if (String(f).endsWith('.keychain-db')) sh('security', ['delete-keychain', path.join(dir, String(f))], { env: envOf(path.join(dir, 'none')) });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const mode = (f) => fs.statSync(f).mode & 0o777;
const snapshot = (dir) => fs.readdirSync(dir).sort().map((n) => `${n}:${fs.statSync(path.join(dir, n)).mtimeMs}`).join('|');

test('setup: security -i の引用と、設定の形', async () => {
  const { quote, checkParams, matching } = await load();
  assert.equal(quote('abc'), '"abc"');
  assert.equal(quote('a b"c\\d'), '"a b\\"c\\\\d"');
  assert.equal(quote('$a`b`$(c)${d}'), '"$a`b`$(c)${d}"');
  for (const bad of ['', 'a\nb', 'a\u0000b', 'x'.repeat(257), null]) assert.throws(() => quote(bad), /password の形/);
  const ok = { user: 'svc', signingDir: '/var/db/x/etc/signing', helper: '/usr/local/libexec/x/release-keychain', certSha1: 'a'.repeat(40), certSha256: 'b'.repeat(64) };
  assert.equal(checkParams(ok).sha1, 'A'.repeat(40));
  for (const bad of [{ user: 'root' }, { signingDir: 'rel/dir' }, { signingDir: '/a b/c' }, { signingDir: '/a/../b' }, { helper: '/a/$(x)' }, { certSha1: 'bantou code signing' }, { certSha256: 'a'.repeat(63) }]) {
    assert.throws(() => checkParams({ ...ok, ...bad }), /設定の/);
  }
  const out = 'Policy: Code Signing\n  Matching identities\n  1) ' + 'A'.repeat(40) + ' "x" (CSSMERR_TP_NOT_TRUSTED)\n     1 identities found\n\n  Valid identities only\n  1) ' + 'B'.repeat(40) + ' "y"\n     1 valid identities found\n';
  assert.deepEqual(matching(out).map((i) => i.sha1), ['A'.repeat(40)]);
});

test('setup: 入口の sh は root でなければ動かず、本体は root の持ち物の配置でなければ動かない', MAC, () => {
  const w = sh('/bin/sh', [path.join(ROOT, 'service', 'keychain', 'release-keychain-setup'), '/tmp/none.p12'], { env: envOf(os.tmpdir()) });
  assert.equal(w.status, 77);
  assert.match(w.stderr, /sudo/);
  const r = sh(process.execPath, [SCRIPT], { env: envOf(os.tmpdir()), input: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /root の持ち物でない/);
});

test('setup: 作成→限定の import→検査→施錠。再実行は検査だけ。相違は何も変えずに拒否', MAC, async () => {
  await withFixture(async ({ dir, helper, params, mod }) => {
    // `$`・バッククォート・$( )・${ } を含む password（security -i が展開すれば import が失敗する）。
    const c = makeP12(dir, 'a', 'a b"c\\d\'e#f$g`id`$(id)${HOME}');
    const lines = [];
    const r = mod.setup(params(c), { p12: c.p12, password: c.password }, (m) => lines.push(m));
    assert.equal(r.state, 'created');
    const secret = fs.readFileSync(r.secretFile, 'utf8');
    assert.match(secret, /^[0-9a-f]{48}$/);
    assert.deepEqual([mode(r.dir), mode(r.keychain), mode(r.secretFile)], [0o700, 0o600, 0o600]);
    assert.equal(fs.existsSync(r.p12), false, 'p12 の写しは残さない');
    const log = lines.join('\n');
    assert.equal(log.includes(secret), false);
    assert.equal(log.includes(c.password), false);
    assert.equal(log.includes(c.certSha1), false);
    // 施錠されていて、helper で解錠すれば専用の HOME から署名でき、施錠すれば署名できない。
    const st = () => sh(helper, ['status', r.keychain], { env: envOf(r.home) }).stdout.trim();
    assert.equal(st(), 'locked');
    const bin = path.join(dir, 'echo');
    fs.copyFileSync('/bin/echo', bin);
    const sign = () => sh('codesign', ['--force', '--sign', c.certSha1, '--keychain', r.keychain, '--timestamp=none', '--options', 'runtime', bin], { env: envOf(r.home), timeout: 30_000 });
    // 施錠中の keychain に codesign を直接は呼ばない（GUI の login 中の Mac では、解錠の password を聞く dialog が出る）。
    // 施錠中に署名できない事は、実機の LaunchDaemon で確かめる（docs/release-service-ops.md 4 章）。
    must(sh(helper, ['unlock', r.keychain, r.secretFile], { env: envOf(r.home) }), 'unlock');
    must(sign(), '解錠後の署名');
    must(sh(helper, ['lock', r.keychain], { env: envOf(r.home) }), 'lock');
    must(sh('codesign', ['--verify', '--strict', bin]), 'verify');
    // 再実行: p12 を渡しても渡さなくても検査だけ。
    const before = snapshot(r.dir);
    assert.equal(mod.setup(params(c)).state, 'inspected');
    assert.equal(mod.setup(params(c), { p12: c.p12, password: 'ignored' }).state, 'inspected');
    assert.equal(st(), 'locked');
    // 別の指紋の登録では拒否し、何も変えない。
    const other = makeP12(dir, 'b', 'pw-b');
    assert.throws(() => mod.setup(params(other), { p12: other.p12, password: other.password }), /登録された指紋/);
    assert.equal(snapshot(r.dir), before);
    assert.equal(st(), 'locked');
    // secret が無くなっていれば拒否する。
    fs.renameSync(r.secretFile, `${r.secretFile}.moved`);
    assert.throws(() => mod.setup(params(c)), /secret の file が無い/);
    fs.renameSync(`${r.secretFile}.moved`, r.secretFile);
  });
});

test('setup: 誤った password・登録と違う p12・壊れた p12 は、作りかけを消して止まる', MAC, async () => {
  await withFixture(async ({ dir, params, mod }) => {
    const c = makeP12(dir, 'a', 'right-pw');
    const other = makeP12(dir, 'b', 'pw-b');
    const cases = [
      ['wrong', params(c, 's1'), { p12: c.p12, password: 'wrong-pw' }, /p12 の password が違う/],
      ['other', params(c, 's2'), { p12: other.p12, password: other.password }, /登録された指紋/],
      ['broken', params(c, 's3'), { p12: Buffer.from('not a p12'), password: 'x' }, /import が失敗/],
      ['none', params(c, 's4'), {}, /p12 が要る/],
    ];
    for (const [name, p, input, re] of cases) {
      assert.throws(() => mod.setup(p, input), re, name);
      const L = mod.layout(p.signingDir);
      for (const f of [L.keychain, L.secretFile, L.p12]) assert.equal(fs.existsSync(f), false, `${name}: ${path.basename(f)} が残っている`);
    }
    // 失敗の後、正しい入力でやり直せる。
    assert.equal(mod.setup(params(c, 's1'), { p12: c.p12, password: c.password }).state, 'created');
  });
});

test('setup: 有効期間の外の証明書は、作りかけを消して止まる', MAC, async () => {
  await withFixture(async ({ dir, params, mod }) => {
    const c = makeP12(dir, 'old', 'pw-old', { expired: true });
    const p = params(c, 's-old');
    assert.throws(() => mod.setup(p, { p12: c.p12, password: c.password }), /証明書が有効期間の外/);
    const L = mod.layout(p.signingDir);
    for (const f of [L.keychain, L.secretFile, L.p12]) assert.equal(fs.existsSync(f), false, `${path.basename(f)} が残っている`);
    // 期限切れで止まった後、有効な証明書の登録で同じ場所にやり直せる。
    const ok = makeP12(dir, 'new', 'pw-new');
    assert.equal(mod.setup(params(ok, 's-old'), { p12: ok.p12, password: ok.password }).state, 'created');
  });
});

test('setup: 失敗の記録（logFile へ 1 行ずつ追記。設定の logFile の形）', async () => {
  const mod = await load();
  const base = { user: '_svc', signingDir: '/tmp/x/signing', helper: '/tmp/x/helper', certSha1: 'A'.repeat(40), certSha256: 'B'.repeat(64) };
  assert.equal('logFile' in mod.checkParams(base), false);
  assert.equal(mod.checkParams({ ...base, logFile: '/tmp/x/log/setup.log' }).logFile, '/tmp/x/log/setup.log');
  for (const bad of ['setup.log', '/tmp/x/../y.log', '/tmp/a b.log', 7]) assert.throws(() => mod.checkParams({ ...base, logFile: bad }), /logFile が不正/, String(bad));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r20-rec-'));
  try {
    const file = path.join(dir, 'setup.log');
    const record = mod.makeRecord({ logFile: file });
    record('開始: p12=あり');
    record('拒否・失敗: import が失敗\n2 行目');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^\d{4}-\d\d-\d\dT[\d:.]+Z op=[0-9a-f]{8} pid=\d+ 開始: p12=あり$/);
    assert.match(lines[1], /拒否・失敗: import が失敗 2 行目$/);
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    // 書けない先でも止まらない（syslog へ回る）。
    assert.doesNotThrow(() => mod.makeRecord({ logFile: path.join(dir, 'none', 'x.log') })('書けない先'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
