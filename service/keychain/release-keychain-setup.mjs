#!/usr/bin/env node
// 署名専用の file 型 keychain を、サービス用の user の物として 1 回だけ作る管理用の command（agent-hand/superbash#20）。
// 使い方: sudo release-keychain-setup [<identity.p12>]（隣の sh の入口が root で受け、サービス用の user に落としてからこの file を起動する）
//   - 設定は、この file の隣の release-keychain-setup.json（root の持ち物）だけから読む: user・node・signingDir・helper・certSha1・certSha256。
//   - root でするのは、p12 を読み取り用に開く事だけ（入口の sh）。この file は root では動かない。p12 は標準入力から、その password は端末から echo なしで読む。
//   - keychain の password は乱数で作り、signingDir の secret の file にだけ置く。password の付く操作は `security -i` の標準入力で渡し、
//     引数・環境変数・出力・log には載せない。security の出力は表示しない（工程の名前と合否だけを出す）。
//   - keychain が既にあれば検査だけをする（登録された指紋の identity が 1 件だけある事）。違えば何も変えずに拒否する。
//   - 途中で失敗したら、作りかけの keychain と secret を消す。p12 の写しは成否に関わらず消す。

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SECURITY = '/usr/bin/security';
const ENV_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;
const P12_MAX = 64 * 1024;

class SetupError extends Error {}
const fail = (m) => new SetupError(m);

/** `security -i` の 1 引数として書く形（二重引用符で囲み、\ と " だけを逃がす）。実機の試験で確かめた規則。 */
// `$` とバッククォートは拒否しない（p12 の password に使える文字）。security -i は shell を通さず、展開しない。
// その事は tests/release-keychain-setup.test.js が、これらを含む password の import で確かめる。
function quote(s) {
  if (typeof s !== 'string' || s.length === 0 || s.length > 256 || /[\u0000-\u001f\u007f]/.test(s)) throw fail('password の形が不正（空・長すぎる・制御文字を含む）');
  return `"${s.replace(/[\\"]/g, '\\$&')}"`;
}

function checkParams(p) {
  if (!p || typeof p !== 'object') throw fail('設定が読めない');
  if (typeof p.user !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(p.user) || p.user === 'root') throw fail('設定の user が不正');
  for (const k of ['signingDir', 'helper']) if (typeof p[k] !== 'string' || !SAFE_PATH.test(p[k]) || p[k].includes('/../')) throw fail(`設定の ${k} が不正（英数字と . _ - / だけの絶対 path）`);
  if (p.node !== undefined && (typeof p.node !== 'string' || !SAFE_PATH.test(p.node))) throw fail('設定の node が不正');
  if (typeof p.certSha1 !== 'string' || !/^[0-9A-Fa-f]{40}$/.test(p.certSha1)) throw fail('設定の certSha1 が不正');
  if (typeof p.certSha256 !== 'string' || !/^[0-9A-Fa-f]{64}$/.test(p.certSha256)) throw fail('設定の certSha256 が不正');
  if (p.logFile !== undefined && (typeof p.logFile !== 'string' || !SAFE_PATH.test(p.logFile) || p.logFile.includes('/../'))) throw fail('設定の logFile が不正（英数字と . _ - / だけの絶対 path）');
  return { user: p.user, signingDir: p.signingDir, helper: p.helper, sha1: p.certSha1.toUpperCase(), sha256: p.certSha256.toUpperCase(), ...(p.logFile ? { logFile: p.logFile } : {}) };
}

function layout(dir) {
  return {
    dir,
    keychain: path.join(dir, 'release.keychain-db'),
    secretFile: path.join(dir, 'keychain.secret'),
    home: path.join(dir, 'home'),
    setupHome: path.join(dir, 'setup-home'),
    p12: path.join(dir, 'import.p12'),
  };
}

/** 子の process は、固定の PATH と指定の HOME だけを持つ（呼び出し側の環境は継がない）。 */
function run(cmd, args, { home, input } = {}) {
  const r = spawnSync(cmd, args, { env: { PATH: ENV_PATH, HOME: home, LANG: 'C' }, input, encoding: 'utf8', timeout: 60_000 });
  return { ok: r.status === 0, status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** find-identity の Matching の節の identity（自己署名は Valid の節に出ないので、Matching で数える）。 */
function matching(out) {
  const ids = [];
  let on = false;
  for (const line of out.split('\n')) {
    if (/Matching identities/.test(line)) on = true;
    else if (/Valid identities/.test(line)) on = false;
    else if (on) {
      const m = /^\s*\d+\)\s+([0-9A-F]{40})\s+"[^"]*"\s*(.*)$/.exec(line);
      if (m) ids.push({ sha1: m[1], note: m[2] });
    }
  }
  return ids;
}

/** keychain の中が、登録された指紋の identity 1 件・証明書 1 件だけである事（解錠は要らない）。 */
function verifyIdentity(p, L) {
  const f = run(SECURITY, ['find-identity', '-p', 'codesigning', L.keychain], { home: L.setupHome });
  const ids = f.ok ? matching(f.stdout) : [];
  if (ids.length !== 1) throw fail(`keychain の identity が 1 件ではない（${ids.length} 件）`);
  if (ids[0].sha1 !== p.sha1) throw fail('keychain の identity が、登録された指紋（SHA-1）と違う');
  if (/CERT_EXPIRED|CERT_NOT_VALID_YET/.test(ids[0].note)) throw fail('証明書が有効期間の外');
  const c = run(SECURITY, ['find-certificate', '-a', '-Z', L.keychain], { home: L.setupHome });
  const sha256 = c.ok ? [...c.stdout.matchAll(/^SHA-256 hash: ([0-9A-F]{64})$/gm)].map((m) => m[1]) : [];
  if (sha256.length !== 1) throw fail(`keychain の証明書が 1 件ではない（${sha256.length} 件）`);
  if (sha256[0] !== p.sha256) throw fail('keychain の証明書が、登録された指紋（SHA-256）と違う');
}

/** 置いた物の持ち主と mode、専用の HOME の検索先（専用の keychain だけ）。 */
function verifyFiles(L) {
  const me = process.geteuid();
  for (const [f, mode, dir] of [[L.dir, 0o700, true], [L.keychain, 0o600, false], [L.secretFile, 0o600, false]]) {
    const st = fs.lstatSync(f);
    if ((dir ? !st.isDirectory() : !st.isFile()) || st.uid !== me || (st.mode & 0o777) !== mode) throw fail(`持ち主か mode が違う: ${path.basename(f)}`);
  }
  const r = run(SECURITY, ['list-keychains', '-d', 'user'], { home: L.home });
  const listed = r.ok ? [...r.stdout.matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
  const real = (f) => {
    try {
      return fs.realpathSync(f);
    } catch {
      return f;
    }
  };
  if (listed.length !== 1 || real(listed[0]) !== real(L.keychain)) throw fail('専用の HOME の検索先が、専用の keychain 1 件だけではない');
}

/** helper で解錠でき、施錠できる事（サービスが job の時に使うのと同じ経路）。 */
function verifyHelper(p, L) {
  const u = run(p.helper, ['unlock', L.keychain, L.secretFile], { home: L.home });
  const s = run(p.helper, ['status', L.keychain], { home: L.home });
  const l = run(p.helper, ['lock', L.keychain], { home: L.home });
  if (!u.ok || s.stdout.trim() !== 'unlocked') throw fail('helper で解錠できない');
  if (!l.ok || run(p.helper, ['status', L.keychain], { home: L.home }).stdout.trim() !== 'locked') throw fail('helper で施錠できない');
}

function inspect(p, L, log) {
  log('keychain は既にある。検査だけをする（何も変えない）');
  if (!fs.existsSync(L.secretFile)) throw fail('keychain はあるが secret の file が無い（何も変えていない）');
  verifyFiles(L);
  verifyIdentity(p, L);
  verifyHelper(p, L);
  log('検査: 合格（登録された指紋の identity が 1 件、helper で解錠・施錠できる）');
  return { state: 'inspected', ...L };
}

/**
 * 専用の keychain を作る（既にあれば検査だけ）。呼ぶ時点で、process はサービス用の user になっている事。
 * input: { p12: Buffer, password: string }（既にある時は要らない）
 */
function setup(params, input = {}, log = () => {}) {
  const p = checkParams(params);
  const L = layout(p.signingDir);
  if (process.geteuid() === 0) throw fail('root のままでは作らない');
  if (fs.existsSync(L.keychain)) return inspect(p, L, log);
  if (!Buffer.isBuffer(input.p12) || input.p12.length === 0 || input.p12.length > P12_MAX) throw fail('p12 が要る（keychain はまだ無い）');
  const pw = quote(input.password);
  if (fs.existsSync(L.secretFile)) throw fail('keychain が無いのに secret の file が残っている（何も変えていない。中を確かめてから消す）');
  fs.mkdirSync(L.dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(L.dir);
  if (!st.isDirectory() || st.uid !== process.geteuid()) throw fail('signingDir がサービス用の user の dir ではない');
  fs.chmodSync(L.dir, 0o700);
  for (const h of [L.home, L.setupHome]) fs.mkdirSync(path.join(h, 'Library', 'Preferences'), { recursive: true, mode: 0o700 });
  const secret = crypto.randomBytes(24).toString('hex');
  let created = false;
  /** password の付く操作。行は標準入力でだけ渡し、出力は捨てる。 */
  const step = (name, line) => {
    const r = run(SECURITY, ['-i'], { home: L.setupHome, input: `${line}\n` });
    if (!r.ok || /returned/.test(r.stderr)) {
      if (name === 'import' && /passphrase/i.test(r.stderr)) throw fail('import が失敗: p12 の password が違う');
      throw fail(`${name} が失敗`);
    }
    log(`${name}: ok`);
  };
  try {
    fs.writeFileSync(L.p12, input.p12, { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(L.secretFile, secret, { mode: 0o600, flag: 'wx' });
    created = true;
    step('create-keychain', `create-keychain -p ${secret} ${L.keychain}`);
    step('set-keychain-settings', `set-keychain-settings -t 600 ${L.keychain}`);
    step('unlock-keychain', `unlock-keychain -p ${secret} ${L.keychain}`);
    step('import', `import ${L.p12} -f pkcs12 -k ${L.keychain} -P ${pw} -T /usr/bin/codesign`);
    step('set-key-partition-list', `set-key-partition-list -S apple-tool:,apple:,codesign: -s -k ${secret} ${L.keychain}`);
    verifyIdentity(p, L);
    log('find-identity: 登録された指紋の identity が 1 件');
    if (!run(SECURITY, ['lock-keychain', L.keychain], { home: L.setupHome }).ok) throw fail('lock-keychain が失敗');
    if (!run(SECURITY, ['list-keychains', '-d', 'user', '-s', L.keychain], { home: L.home }).ok) throw fail('専用の HOME の検索先を登録できない');
    fs.chmodSync(L.keychain, 0o600);
    verifyFiles(L);
    verifyHelper(p, L);
    log('helper: 解錠・施錠できる。施錠して終わる');
    return { state: 'created', ...L };
  } catch (e) {
    if (created) {
      if (fs.existsSync(L.keychain)) run(SECURITY, ['delete-keychain', L.keychain], { home: L.setupHome });
      fs.rmSync(L.keychain, { force: true });
      fs.rmSync(L.secretFile, { force: true });
      log('失敗したので、作りかけの keychain と secret を消した');
    }
    throw e instanceof SetupError ? e : fail('予期しない失敗');
  } finally {
    fs.rmSync(L.p12, { force: true });
  }
}

// ---- 入口（root の持ち物の sh `release-keychain-setup` が、サービス用の user に落としてから起動する）

function rootOwned(f) {
  const st = fs.lstatSync(f);
  return st.uid === 0 && (st.mode & 0o022) === 0 && !st.isSymbolicLink();
}

function readLine(fd) {
  const out = [];
  const b = Buffer.alloc(1);
  for (;;) {
    let n;
    try {
      n = fs.readSync(fd, b, 0, 1, null);
    } catch (e) {
      if (e.code === 'EAGAIN') continue;
      throw e;
    }
    if (n === 0 || b[0] === 10) break;
    if (b[0] !== 13) out.push(b[0]);
    if (out.length > 1024) throw fail('入力が長すぎる');
  }
  return Buffer.from(out).toString('utf8');
}

function promptHidden(label) {
  let fd;
  try {
    fd = fs.openSync('/dev/tty', 'r+');
  } catch {
    throw fail('端末が無い（端末から実行する）');
  }
  try {
    fs.writeSync(fd, label);
    spawnSync('/bin/stty', ['-echo'], { stdio: [fd, 'ignore', 'ignore'] });
    try {
      return readLine(fd);
    } finally {
      spawnSync('/bin/stty', ['echo'], { stdio: [fd, 'ignore', 'ignore'] });
      fs.writeSync(fd, '\n');
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** 標準入力から p12 を読む（入口の sh が root で開いた file）。 */
function readP12Stdin() {
  const chunks = [];
  let total = 0;
  const b = Buffer.alloc(8192);
  for (;;) {
    let n;
    try {
      n = fs.readSync(0, b, 0, b.length, null);
    } catch (e) {
      if (e.code === 'EAGAIN') continue;
      if (e.code === 'EOF') break;
      throw fail('p12 が読めない');
    }
    if (n === 0) break;
    total += n;
    if (total > P12_MAX) throw fail('p12 の形が不正（64KB まで）');
    chunks.push(Buffer.from(b.subarray(0, n)));
  }
  if (total === 0) throw fail('p12 が空');
  return Buffer.concat(chunks);
}

/**
 * 実行の記録（開始・工程の合否・拒否や失敗の理由）を 1 行ずつ残す。秘密・指紋・password は渡さない事（工程の名前と合否だけ）。
 * 設定の logFile が分かった後はその file へ追記し、分かる前と書けない時は syslog（logger）へ出す。記録の失敗では止めない。
 */
function makeRecord(state) {
  const op = state.op ?? crypto.randomBytes(4).toString('hex');
  return (m) => {
    const text = `op=${op} pid=${process.pid} ${String(m).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 400)}`;
    try {
      if (state.logFile) {
        fs.appendFileSync(state.logFile, `${new Date().toISOString()} ${text}\n`, { mode: 0o600 });
        return;
      }
    } catch {
      // 下の syslog へ
    }
    try {
      spawnSync('/usr/bin/logger', ['-t', 'release-keychain-setup', text], { env: { PATH: ENV_PATH }, stdio: 'ignore', timeout: 5000 });
    } catch {
      // 記録できなくても続ける
    }
  };
}

function main(argv) {
  const state = { logFile: null };
  const record = makeRecord(state);
  const say = (m) => {
    process.stdout.write(`release-keychain-setup: ${m}\n`);
    record(m);
  };
  try {
    if (process.platform !== 'darwin') throw fail('mac でだけ動く');
    if (process.geteuid() === 0 || process.getuid() === 0) throw fail('root では動かさない（sudo release-keychain-setup から起動する）');
    if (argv.some((a) => a !== '--p12-stdin')) throw fail('使い方: sudo release-keychain-setup [<identity.p12>]');
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    const paramsFile = path.join(path.dirname(self), 'release-keychain-setup.json');
    for (const f of [self, path.dirname(self), paramsFile]) if (!rootOwned(f)) throw fail(`root の持ち物でないか、ほかの user が書ける: ${path.basename(f)}`);
    const raw = JSON.parse(fs.readFileSync(paramsFile, 'utf8'));
    const p = checkParams(raw);
    if (!rootOwned(p.helper) || !rootOwned(path.dirname(p.helper))) throw fail('helper が root の持ち物でないか、ほかの user が書ける');
    if (os.userInfo().username !== p.user) throw fail('サービス用の user で動いていない');
    process.umask(0o077);
    state.logFile = p.logFile ?? null;
    record(`開始: p12=${argv.includes('--p12-stdin') ? 'あり' : 'なし'}`);
    const input = {};
    if (argv.includes('--p12-stdin')) {
      input.p12 = readP12Stdin();
      input.password = promptHidden('p12 の password（表示しない）: ');
    }
    const r = setup(raw, input, say);
    say(r.state === 'created' ? `完了: 専用の keychain を作った（${r.dir}）。p12 の写しは消した。元の p12 は手で消す` : '完了: 変更なし');
    record('終了: 成功 exit=0');
    return 0;
  } catch (e) {
    const why = e instanceof SetupError ? e.message : '予期しない失敗';
    process.stderr.write(`release-keychain-setup: 拒否・失敗: ${why}\n`);
    record(`拒否・失敗: ${why}`);
    record('終了: 失敗 exit=1');
    return 1;
  }
}

const invoked = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invoked) process.exit(main(process.argv.slice(2)));

export { setup, quote, checkParams, layout, matching, main, makeRecord };
