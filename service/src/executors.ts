// 工程の実行系（展開の検査・署名・検証・再梱包）。署名機の上で、登録された方式だけで署名する。
// 方式・identity・期待する arch は製品の登録で決まり、要求からは受けない。鍵が無ければ止める（ほかの方式へ落とさない）。
// 子 process は引数の配列で起動し、環境は最小にする（資格情報の変数を渡さない）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { inspectZip, packApp } from '../../tools/macbuild/src/lib/app-zip.ts';
import * as codesign from '../../tools/macbuild/src/lib/codesign.ts';
import { UsageError } from '../../tools/macbuild/src/lib/errors.ts';
import { runSync } from '../../tools/macbuild/src/lib/proc.ts';
import { MinisignError, readSecretKey, signFile, verifyFile } from './minisign.ts';
import { StageError } from './runner.ts';

const ZIP_LIMIT = 0xffffffff - 1;
const LAYOUT = { 'app-archive': 'app', 'cli-archive': 'dir' };
const MACHO = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf, 0xbebafeca, 0xbfbafeca]);
const KEY_MISSING_RE = /no identity found|errSecInternalComponent|User interaction is not allowed|item could not be found/i;

function isMachO(file) {
  const b = Buffer.alloc(8);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    if (fs.readSync(fd, b, 0, 8, 0) < 8) return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const magic = b.readUInt32BE(0);
  if (!MACHO.has(magic)) return false;
  // fat の magic は Java の class と同じ。arch の数が小さい物だけを Mach-O とみなす。
  if (magic === 0xcafebabe || magic === 0xcafebabf) return b.readUInt32BE(4) < 64;
  return true;
}

/** dir の下の Mach-O（base からの相対 path）。深い物から。 */
function machOFiles(base) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile() && isMachO(p)) out.push(r);
    }
  };
  walk(base, '');
  return out.sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? -1 : 1));
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * `security find-identity -p codesigning <keychain>` の「Matching identities」の節の identity。
 * 自己署名の証明書は「Valid identities only」に出ないので、Matching の節で数える。note は末尾の括弧（期限切れなど）。
 */
export function matchingIdentities(text) {
  const s = String(text);
  const from = s.indexOf('Matching identities');
  if (from < 0) return [];
  const to = s.indexOf('Valid identities only', from);
  const out = [];
  for (const m of s.slice(from, to < 0 ? undefined : to).matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"[^"\n]*"(.*)$/gm)) out.push({ sha1: m[1], note: m[2].trim() });
  return out;
}

export function createExecutors({ config, tool = codesign, platform = process.platform } = {}) {
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME ?? '', LANG: 'C' };
  // 署名専用の keychain（管理設定）。鍵を使う子 process だけ、HOME を専用の dir に向ける（検索先がその keychain だけになる）。
  const kc = config.signing ?? null;
  const keyEnv = kc ? { ...env, HOME: kc.home } : env;
  const workOf = (ctx) => path.join(config.dataDir, 'work', ctx.job.id);
  const limitOf = (project) => Math.min(project.maxBytes * 8, ZIP_LIMIT);

  function layoutOf(ctx) {
    // 複数の app を登録した製品の app は、頂に複数の Name.app を持つ形（'apps'）。
    const layout = LAYOUT[ctx.input.kind] === 'app' && ctx.project.output?.apps ? 'apps' : LAYOUT[ctx.input.kind];
    if (!layout) throw new StageError('archive-invalid', 'この種類の入力は署名の対象でない', { resumable: false });
    return layout;
  }

  /** 製品の登録から、署名の方式と identity を決める。 */
  function planOf(project) {
    const method = project.signing.method;
    if (method === 'adhoc') return { method, identity: null, sha256: null, expected: 'adhoc', env, redact: (s) => String(s) };
    const s = project.signing;
    const name = typeof s.identity === 'string' ? s.identity : '';
    // identity は証明書の SHA-1 の完全一致で選ぶ（名前では選ばない）。
    const sha1 = typeof s.certSha1 === 'string' ? s.certSha1.toUpperCase() : '';
    const sha256 = typeof s.certSha256 === 'string' ? s.certSha256.toLowerCase() : '';
    const hide = [[name, '<identity>'], [sha1, '<identity>'], [kc?.keychain, '<keychain>'], [kc?.secretFile, '<secret-file>']].filter(([v]) => typeof v === 'string' && v.length >= 4);
    const redact = (t) => hide.reduce((a, [v, to]) => a.split(v).join(to), String(t));
    return { method, identity: sha1, sha256, expected: 'certificate', env: keyEnv, redact };
  }

  /**
   * 署名専用の keychain を helper で解錠し、登録された指紋の identity がその keychain にちょうど 1 件ある事を確かめる。
   * 既定の検索先からは探さない。使えなければ止める（ほかの方式へ落とさない）。
   */
  function openKey(plan) {
    if (plan.method === 'adhoc') return;
    const gone = (why, step) => new StageError('signing-key-unavailable', `登録された方式（${plan.method}）の鍵が使えない: ${why}`, { step, resumable: true });
    if (!kc) throw gone('署名専用の keychain が管理設定に登録されていない', 'keychain-config');
    if (!plan.identity || !plan.sha256) throw gone('証明書の指紋が登録されていない', 'keychain-config');
    const u = runSync(kc.helper, ['unlock', kc.keychain, kc.secretFile], { env: plan.env, timeout: 60_000 });
    if (!u.ok) throw gone('署名専用の keychain を解錠できない', 'keychain-unlock');
    const r = runSync('security', ['find-identity', '-p', 'codesigning', kc.keychain], { env: plan.env, timeout: 60_000 });
    const ids = r.ok ? matchingIdentities(r.stdout) : [];
    if (ids.length !== 1 || ids[0].sha1 !== plan.identity) throw gone('署名専用の keychain の identity が、登録された指紋の 1 件だけではない', 'find-identity');
    if (/CERT_EXPIRED|CERT_NOT_VALID_YET/.test(ids[0].note)) throw gone('証明書が有効期間の外', 'find-identity');
  }

  /** 署名専用の keychain を施錠する（鍵を使わない方式では何もしない）。 */
  function closeKey(plan) {
    if (plan.method === 'adhoc' || !kc) return true;
    return runSync(kc.helper, ['lock', kc.keychain], { env: plan.env, timeout: 60_000 }).ok;
  }

  async function extract(ctx, destination) {
    fs.rmSync(destination, { recursive: true, force: true });
    fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
    return inspectZip(ctx.input.path, { maxBytes: limitOf(ctx.project), destination, layout: layoutOf(ctx) });
  }

  /** 署名の対象の頂（先頭が主）。複数 app の製品は、頂の app が登録とちょうど同じ時だけ通す。 */
  function rootsOf(ctx, archive) {
    if (layoutOf(ctx) !== 'apps') return [archive.root];
    const want = ctx.project.output.apps;
    const got = [...(archive.roots ?? [])].sort();
    if (got.length !== want.length || [...want].sort().some((a, i) => a !== got[i])) throw new StageError('archive-invalid', '頂の app が登録と違う', { resumable: false });
    return [...want];
  }

  function asArchiveError(e) {
    if (e instanceof UsageError) return new StageError('archive-invalid', e.message, { resumable: false });
    return e;
  }

  /** 展開し、Mach-O を深い物から署名し、app なら最後に bundle を署名する。 */
  async function signTree(ctx) {
    if (platform !== 'darwin') throw new StageError('signing-key-unavailable', 'mac（darwin）でしか署名できない', { resumable: true });
    const plan = planOf(ctx.project);
    let state;
    try {
      openKey(plan);
      state = await signUnlocked(ctx, plan);
    } catch (e) {
      // 失敗しても施錠する。元の失敗は上書きしないが、施錠の失敗は捨てずに理由へ足す。
      if (!closeKey(plan) && e instanceof StageError) e.message = `${e.message}（署名専用の keychain の施錠にも失敗）`;
      throw e;
    }
    // 署名が通っても、施錠できなければ失敗にする。
    if (!closeKey(plan)) throw new StageError('signing-failed', '署名専用の keychain を施錠できない', { step: 'keychain-lock', resumable: true });
    return state;
  }

  async function signUnlocked(ctx, plan) {
    const w = workOf(ctx);
    const tree = path.join(w, 'tree');
    fs.rmSync(path.join(w, 'signed.json'), { force: true });
    let archive;
    try {
      archive = await extract(ctx, tree);
    } catch (e) {
      throw asArchiveError(e);
    }
    const layout = layoutOf(ctx);
    const roots = rootsOf(ctx, archive);
    const perRoot = roots.map((root) => machOFiles(path.join(tree, root)).map((r) => `${root}/${r}`));
    if (perRoot.some((f) => f.length === 0)) throw new StageError('archive-invalid', '署名する実行 file（Mach-O）が無い', { resumable: false });
    const files = perRoot.flat();
    if (files.length === 0) throw new StageError('archive-invalid', '署名する実行 file（Mach-O）が無い', { resumable: false });
    const targets = layout === 'dir' ? files : roots.flatMap((root, i) => [...perRoot[i], root]);
    for (const rel of targets) {
      if (ctx.signal.aborted) throw new StageError('interrupted', '中断', { resumable: true });
      const s = tool.sign(path.join(tree, rel), { identity: plan.identity ?? '-', keychain: plan.method === 'adhoc' ? undefined : kc.keychain, noTimestamp: plan.method !== 'developer-id', runtime: ctx.project.signing.runtime === true, env: plan.env });
      if (!s.ok) {
        const msg = plan.redact(s.message ?? '');
        if (plan.method !== 'adhoc' && KEY_MISSING_RE.test(msg)) throw new StageError('signing-key-unavailable', `登録された方式（${plan.method}）の鍵が使えない: ${msg}`, { step: 'codesign', resumable: true });
        throw new StageError('signing-failed', `署名が失敗: ${msg}`, { step: 'codesign', resumable: true });
      }
    }
    const state = { root: roots[0], roots, layout, files, targets };
    fs.writeFileSync(path.join(w, 'signed.json'), JSON.stringify(state), { mode: 0o600 });
    return state;
  }

  function readSigned(ctx) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(workOf(ctx), 'signed.json'), 'utf8'));
      return fs.existsSync(path.join(workOf(ctx), 'tree', s.root)) ? s : null;
    } catch {
      return null;
    }
  }

  /** 署名の確かめ: codesign の検証・方式・runtime・identifier・arch を、製品の登録と照合する。 */
  function checkTree(ctx, base, state) {
    const plan = planOf(ctx.project);
    const want = ctx.project.signing;
    const mismatch = (m) => new StageError('signature-mismatch', m, { step: 'codesign-verify', resumable: true });
    for (const rel of state.targets) {
      const p = path.join(base, rel);
      const v = tool.verify(p, { env: plan.env });
      if (!v.ok) throw mismatch(`署名の確かめが通らない: ${plan.redact(v.message ?? '')}`);
      const d = tool.describe(p, { env: plan.env });
      if (d.kind !== plan.expected) throw mismatch(`署名が ${plan.expected} でない（${d.kind}）`);
      // 署名した leaf の証明書を取り出し、登録された SHA-256 と照合する（名前や Authority の表示では決めない）。
      if (plan.sha256 && tool.leafSha256(p, { env: plan.env, dir: workOf(ctx) }) !== plan.sha256) throw mismatch('署名した証明書が登録された指紋と違う');
      if (typeof want.runtime === 'boolean' && d.runtime !== want.runtime) throw mismatch('hardened runtime の flag が登録と違う');
      if (rel === state.root && typeof want.identifier === 'string' && d.identifier !== want.identifier) throw mismatch('identifier が登録と違う');
    }
    if (ctx.project.arch) {
      const expected = [...ctx.project.arch].sort().join(' ');
      for (const rel of state.files) {
        const r = runSync('lipo', ['-archs', path.join(base, rel)], { env, timeout: 60_000 });
        const got = r.ok ? r.stdout.trim().split(/\s+/).sort().join(' ') : '';
        if (got !== expected) throw new StageError('arch-mismatch', `アーキテクチャが登録と違う（${got || '読めない'}）`, { step: 'lipo', resumable: false });
      }
    }
  }

  /** 配る物の形と名前（製品の登録で決まる。既定は zip）。 */
  function outputOf(ctx) {
    const o = ctx.project.output ?? {};
    const format = o.format === 'dmg' || o.format === 'tar.gz' ? o.format : 'zip';
    const name = (typeof o.name === 'string' ? o.name : `${ctx.projectId}-{version}-signed.${format}`).replaceAll('{version}', ctx.job.version);
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(name) || name.includes('..')) throw new StageError('signature-mismatch', '配る物の名前が不正', { step: 'output-name', resumable: false });
    return { format, name, volumeName: typeof o.volumeName === 'string' ? o.volumeName : null };
  }

  /** 署名した app を dmg にし、dmg を検査し、読み取り専用で mount した中身の署名をもう一度確かめる（Finder を使わない）。 */
  function packDmg(ctx, state, out, volumeName) {
    const w = workOf(ctx);
    const tree = path.join(w, 'tree');
    const fail = (step, r, resumable = true) => new StageError('signature-mismatch', `dmg の梱包が失敗（${step}）: ${String((r && (r.stderr || r.message)) || '').trim().slice(-300)}`, { step, resumable });
    if (state.layout !== 'app' && state.layout !== 'apps') throw fail('dmg-layout', null, false);
    const roots = state.roots ?? [state.root];
    const entries = fs.readdirSync(tree);
    if (entries.length !== roots.length || roots.some((x) => !entries.includes(x))) throw fail('dmg-layout', null, false);
    const mnt = path.join(w, 'check');
    const detach = () => {
      if (runSync('hdiutil', ['detach', '-quiet', mnt], { env, timeout: 120_000 }).ok) return true;
      return runSync('hdiutil', ['detach', '-quiet', '-force', mnt], { env, timeout: 120_000 }).ok;
    };
    if (fs.existsSync(mnt)) detach(); // 前の実行が mount を残していれば外す
    fs.rmSync(mnt, { recursive: true, force: true });
    const vol = volumeName ?? state.root.replace(/\.app$/, '');
    // 複数 app の dmg は、app の写しと /Applications へのリンクを並べた dir から作る（署名した tree にはリンクを足さない）。
    let src = tree;
    let r;
    const stage = path.join(w, 'stage');
    fs.rmSync(stage, { recursive: true, force: true });
    if (state.layout === 'apps') {
      fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
      for (const root of roots) {
        r = runSync('ditto', [path.join(tree, root), path.join(stage, root)], { env, timeout: 900_000 });
        if (!r.ok) throw fail('dmg-stage', r);
      }
      fs.symlinkSync('/Applications', path.join(stage, 'Applications'));
      src = stage;
    }
    r = runSync('hdiutil', ['create', '-quiet', '-volname', vol, '-srcfolder', src, '-format', 'UDZO', '-ov', out], { env, timeout: 900_000 });
    fs.rmSync(stage, { recursive: true, force: true });
    if (!r.ok) throw fail('dmg-create', r);
    r = runSync('hdiutil', ['verify', '-quiet', out], { env, timeout: 600_000 });
    if (!r.ok) throw fail('dmg-verify', r);
    fs.mkdirSync(mnt, { recursive: true, mode: 0o700 });
    r = runSync('hdiutil', ['attach', '-quiet', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt, out], { env, timeout: 300_000 });
    if (!r.ok) {
      fs.rmSync(mnt, { recursive: true, force: true });
      throw fail('dmg-attach', r);
    }
    let detached = false;
    try {
      checkTree(ctx, mnt, state);
    } finally {
      detached = detach();
      if (detached) fs.rmSync(mnt, { recursive: true, force: true });
    }
    if (!detached) throw fail('dmg-detach', null);
  }

  /**
   * Tauri updater の更新アセット: 主 app だけの tar.gz・その署名（.sig）・manifest（latest.json の形）を out に作る。
   * tar.gz は展開し直して署名を確かめ、.sig は登録された公開鍵で確かめてから返す。鍵と password は message に載せない。
   */
  function packUpdater(ctx, state, outDir, up) {
    const w = workOf(ctx);
    const fail = (step, m, resumable = true) => new StageError('signature-mismatch', `更新アセットの梱包が失敗（${step}）: ${String(m || '').trim().slice(-300)}`, { step, resumable });
    const tgz = path.join(outDir, up.archive);
    const tenv = { ...env, COPYFILE_DISABLE: '1' };
    let r = runSync('tar', ['-czf', tgz, '--uid', '0', '--gid', '0', '--numeric-owner', '-C', path.join(w, 'tree'), state.root], { env: tenv, timeout: 900_000 });
    if (!r.ok) throw fail('updater-tar', r.stderr || r.message);
    const check = path.join(w, 'check');
    fs.rmSync(check, { recursive: true, force: true });
    fs.mkdirSync(check, { recursive: true, mode: 0o700 });
    try {
      r = runSync('tar', ['-xzf', tgz, '-C', check], { env: tenv, timeout: 900_000 });
      if (!r.ok) throw fail('updater-extract', r.stderr || r.message);
      const own = (rel) => rel === state.root || rel.startsWith(`${state.root}/`);
      checkTree(ctx, check, { ...state, files: state.files.filter(own), targets: state.targets.filter(own) });
    } finally {
      fs.rmSync(check, { recursive: true, force: true });
    }
    let sig;
    try {
      const password = up.passwordFile ? fs.readFileSync(up.passwordFile, 'utf8').replace(/\r?\n$/, '') : '';
      const secret = readSecretKey(fs.readFileSync(up.keyFile, 'utf8'), password);
      sig = signFile(tgz, secret, { fileName: up.archive });
      verifyFile(tgz, sig.encoded, up.publicKey);
    } catch (e) {
      throw new StageError('signing-key-unavailable', `更新アセットの署名の鍵が使えない: ${e instanceof MinisignError ? e.message : '鍵の file が読めない'}`, { step: 'updater-key', resumable: true });
    }
    fs.writeFileSync(`${tgz}.sig`, sig.encoded, { mode: 0o600 });
    const manifest = { version: ctx.job.version, notes: up.notes, pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), platforms: { [up.target]: { signature: sig.encoded, url: up.url.replaceAll('{version}', ctx.job.version) } } };
    fs.writeFileSync(path.join(outDir, up.manifest), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    return [up.archive, `${up.archive}.sig`, up.manifest];
  }

  /** 署名した CLI の root の中身を頂に置いた tar.gz にし、展開し直して署名をもう一度確かめる（所有者の名前は入れない）。 */
  function packTarGz(ctx, state, out) {
    const w = workOf(ctx);
    const fail = (step, r, resumable = true) => new StageError('signature-mismatch', `tar.gz の梱包が失敗（${step}）: ${String((r && (r.stderr || r.message)) || '').trim().slice(-300)}`, { step, resumable });
    if (state.layout !== 'dir') throw fail('tar-layout', null, false);
    const root = path.join(w, 'tree', state.root);
    const names = fs.readdirSync(root).sort();
    if (names.length === 0 || names.some((n) => n.startsWith('-'))) throw fail('tar-layout', null, false);
    const tenv = { ...env, COPYFILE_DISABLE: '1' };
    let r = runSync('tar', ['-czf', out, '--uid', '0', '--gid', '0', '--numeric-owner', '-C', root, ...names], { env: tenv, timeout: 900_000 });
    if (!r.ok) throw fail('tar-create', r);
    const check = path.join(w, 'check');
    fs.rmSync(check, { recursive: true, force: true });
    fs.mkdirSync(path.join(check, state.root), { recursive: true, mode: 0o700 });
    try {
      r = runSync('tar', ['-xzf', out, '-C', path.join(check, state.root)], { env: tenv, timeout: 900_000 });
      if (!r.ok) throw fail('tar-extract', r);
      checkTree(ctx, check, state);
    } finally {
      fs.rmSync(check, { recursive: true, force: true });
    }
  }

  return {
    /** 展開の検査（全内容と CRC）。ここでは展開しない。 */
    async validating(ctx) {
      try {
        rootsOf(ctx, await inspectZip(ctx.input.path, { maxBytes: limitOf(ctx.project), layout: layoutOf(ctx) }));
      } catch (e) {
        throw asArchiveError(e);
      }
    },

    async signing(ctx) {
      const plan = planOf(ctx.project);
      await signTree(ctx);
      return { signing: { method: plan.method, verified: false } };
    },

    /** 署名を確かめ、zip に戻し、戻した zip を展開し直してもう一度確かめる。 */
    async verifying(ctx) {
      const plan = planOf(ctx.project);
      const w = workOf(ctx);
      const state = readSigned(ctx) ?? (await signTree(ctx));
      checkTree(ctx, path.join(w, 'tree'), state);
      const outDir = path.join(w, 'out');
      fs.rmSync(outDir, { recursive: true, force: true });
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
      const { format, name, volumeName } = outputOf(ctx);
      const out = path.join(outDir, name);
      // publish は、同じ入力の verify が合格した成果物をそのまま配る（梱包し直すと別の byte 列になる）。
      // 台帳の名前・大きさ・hash と合う物が残っている時だけ使い、無ければ下で梱包する。
      const up = format === 'dmg' ? (ctx.project.output?.updater ?? null) : null;
      const names = up ? [name, up.archive, `${up.archive}.sig`, up.manifest] : [name];
      if (new Set(names).size !== names.length) throw new StageError('signature-mismatch', '配る物の名前が重なっている', { step: 'output-name', resumable: false });
      const evs = ctx.evidence && ctx.evidence.id !== ctx.job.id && Array.isArray(ctx.evidence.artifacts) ? ctx.evidence.artifacts : [];
      // 更新アセットのある製品は、全部の成果物が台帳どおりに残っている時だけ、まとめてそのまま使う。
      if (up && evs.length === names.length && evs.every((a, i) => a.name === names[i])) {
        let same = true;
        for (const a of evs) {
          const src = path.join(config.dataDir, 'work', ctx.evidence.id, 'out', a.name);
          let size = -1;
          try {
            size = fs.statSync(src).size;
          } catch {
            // 残っていなければ梱包する
          }
          if (size !== a.bytes || (await sha256File(src)) !== a.sha256) {
            same = false;
            break;
          }
        }
        if (same) {
          for (const a of evs) {
            fs.copyFileSync(path.join(config.dataDir, 'work', ctx.evidence.id, 'out', a.name), path.join(outDir, a.name));
            fs.chmodSync(path.join(outDir, a.name), 0o400);
          }
          return { signing: { method: plan.method, verified: true }, artifacts: evs.map((a) => ({ name: a.name, sha256: a.sha256, bytes: a.bytes })) };
        }
      }
      const ev = !up && evs.length ? evs[0] : null;
      if (ev && ev.name === name) {
        const src = path.join(config.dataDir, 'work', ctx.evidence.id, 'out', name);
        let size = -1;
        try {
          size = fs.statSync(src).size;
        } catch {
          // 残っていなければ梱包する
        }
        if (size === ev.bytes && (await sha256File(src)) === ev.sha256) {
          fs.copyFileSync(src, out);
          fs.chmodSync(out, 0o400);
          return { signing: { method: plan.method, verified: true }, artifacts: [{ name, sha256: ev.sha256, bytes: ev.bytes }] };
        }
      }
      if (format === 'dmg') {
        packDmg(ctx, state, out, volumeName);
        if (up) {
          fs.chmodSync(out, 0o400);
          const arts = [{ name, sha256: await sha256File(out), bytes: fs.statSync(out).size }];
          for (const n of packUpdater(ctx, state, outDir, up)) {
            const f = path.join(outDir, n);
            fs.chmodSync(f, 0o400);
            arts.push({ name: n, sha256: await sha256File(f), bytes: fs.statSync(f).size });
          }
          return { signing: { method: plan.method, verified: true }, artifacts: arts };
        }
        fs.chmodSync(out, 0o400);
        return { signing: { method: plan.method, verified: true }, artifacts: [{ name, sha256: await sha256File(out), bytes: fs.statSync(out).size }] };
      }
      if (format === 'tar.gz') {
        packTarGz(ctx, state, out);
        fs.chmodSync(out, 0o400);
        return { signing: { method: plan.method, verified: true }, artifacts: [{ name, sha256: await sha256File(out), bytes: fs.statSync(out).size }] };
      }
      await packApp(path.join(w, 'tree', state.root), out);
      const check = path.join(w, 'check');
      fs.rmSync(check, { recursive: true, force: true });
      fs.mkdirSync(check, { recursive: true, mode: 0o700 });
      try {
        await inspectZip(out, { maxBytes: ZIP_LIMIT, destination: check, layout: state.layout });
        checkTree(ctx, check, state);
      } catch (e) {
        if (e instanceof UsageError) throw new StageError('signature-mismatch', `梱包し直した物が読めない: ${e.message}`, { step: 'repack', resumable: true });
        throw e;
      } finally {
        fs.rmSync(check, { recursive: true, force: true });
      }
      fs.chmodSync(out, 0o400);
      return { signing: { method: plan.method, verified: true }, artifacts: [{ name, sha256: await sha256File(out), bytes: fs.statSync(out).size }] };
    },
  };
}
