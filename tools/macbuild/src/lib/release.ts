// upload のキーまたは成果物 URL から app を確保し、中から署名して GitHub release を作る。
// upload の保存物には手を加えず、署名済み zip は gh の失敗でも残す。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, reportWarnings, codesignIdentity } from './config.ts';
import { EXIT, EnvError, UsageError } from './errors.ts';
import { scrubEnv, secretsOf, makeRedactor } from './secrets.ts';
import { which, runSync, firstLine } from './proc.ts';
import { DEFAULT_MAX_BYTES, positiveInteger } from './upload.ts';
import { copyUpload } from './upload-store.ts';
import { artifactUrl, downloadZip } from './download.ts';
import { inspectZip, packApp } from './app-zip.ts';
import { signApp } from './sign-app.ts';
import * as common from './release-input.ts';

function redactValue(value, redact) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, redact));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v, redact)]));
  return value;
}

async function releaseArtifact(values, { env = process.env, cwd = process.cwd(), stderr = process.stderr } = {}) {
  if (process.platform !== 'darwin') throw new EnvError('mac（darwin）でしか動かない');
  let work = null;
  let redact = makeRedactor([]);
  const result = { ok: false, signing: null, verified: false, signature: null, asset: null, release: null };
  try {
    // 引数を検査してから取得・署名・公開を始める。
    const repo = common.parseRepo(values.repo);
    const tag = common.checkTag(values.tag);
    common.checkTarget(values.target);
    const notes = common.readNotes(values.notesFile, cwd);
    const maxBytes = positiveInteger(values.maxBytes, DEFAULT_MAX_BYTES, 'max-bytes');
    if (typeof values.source !== 'string' || !values.source) throw new UsageError('source が無い');
    const sourceUrl = /^https?:/i.test(values.source) ? artifactUrl(values.source) : null;
    let entitlements = null;
    if (values.entitlements !== undefined) {
      entitlements = path.resolve(cwd, values.entitlements);
      try {
        if (!fs.statSync(entitlements).isFile()) throw new Error('not-file');
      } catch { throw new UsageError('entitlements の file が無い'); }
    }
    const config = loadConfig({ env, cwd });
    const secrets = secretsOf(config, env);
    // gh 自身が認証する。値を子の引数や出力に写さない。
    for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) {
      if (typeof env[name] === 'string' && env[name]) secrets.push([env[name], '<secret>']);
    }
    if (sourceUrl) {
      secrets.push([values.source, '<url>']);
      for (const part of sourceUrl.pathname.split('/')) {
        if (/^[0-9a-f]{64}$/i.test(part)) secrets.push([part, '<upload-token>']);
      }
    }
    redact = makeRedactor(secrets);
    reportWarnings(config, { write: (s) => stderr.write(redact(s)) });
    result.signing = config.signingMode;
    const toolEnv = scrubEnv(env, config);
    if (!which('codesign', toolEnv)) throw new EnvError('codesign が無い');
    const gh = which('gh', toolEnv);
    if (!gh) throw new EnvError('gh が PATH に無い');
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'superbash-bantou-release-'));
    fs.chmodSync(work, 0o700);
    const input = path.join(work, 'input.zip');
    if (sourceUrl) await downloadZip(sourceUrl, input, maxBytes);
    else copyUpload(values.source, input);
    const extracted = path.join(work, 'extracted');
    fs.mkdirSync(extracted, { mode: 0o700 });
    const archive = await inspectZip(input, { maxBytes, destination: extracted });
    const app = path.join(extracted, archive.root);
    const signed = signApp(app, {
      identity: codesignIdentity(config), entitlements,
      noTimestamp: Boolean(values.noTimestamp), env: toolEnv, redact,
    });
    result.verified = signed.verified;
    result.signature = signed.signature;
    if (!signed.ok) return { exitCode: EXIT.FAIL, result: redactValue({ ...result, error: signed.error }, redact) };
    // 固定の asset 名にして gh の path#label 解釈を避ける。
    const asset = path.join(work, 'signed-app.zip');
    await packApp(app, asset);
    result.asset = asset;
    const title = values.title !== undefined ? values.title : tag;
    const args = ['release', 'create', tag, asset, `--repo=${repo.full}`, `--title=${title}`];
    args.push(notes ? `--notes-file=${notes.abs}` : '--notes=');
    if (values.target !== undefined) args.push(`--target=${values.target}`);
    if (values.draft) args.push('--draft');
    if (values.prerelease) args.push('--prerelease');
    const r = runSync(gh, args, { cwd, env: {
      ...toolEnv, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1',
    }, timeout: 9 * 60_000 });
    if (!r.ok) {
      const detail = firstLine(redact(r.stderr || r.stdout));
      const why = r.error ? r.error.code || '起動失敗' : `終了 code ${r.status}`;
      return { exitCode: EXIT.FAIL, result: redactValue({ ...result, error: `release の作成が失敗: ${why}${detail ? ': ' + detail : ''}` }, redact) };
    }
    // gh が返した URL だけ。無ければ null。
    const match = r.stdout.match(/https?:\/\/[^\s'"<>]+/) || r.stderr.match(/https?:\/\/[^\s'"<>]+/);
    result.release = match ? match[0] : null;
    result.ok = true;
    return { exitCode: EXIT.OK, result: redactValue(result, redact) };
  } catch (error) {
    const exitCode = typeof error.exitCode === 'number' ? error.exitCode : EXIT.FAIL;
    return { exitCode, result: redactValue({ ...result, error: String(error.message || error) }, redact) };
  } finally {
    if (work) {
      // 公開に失敗した場合も完成済み asset は残す。受信物と展開物は残さない。
      if (result.asset) {
        try { fs.rmSync(path.join(work, 'input.zip'), { force: true }); } catch {}
        try { fs.rmSync(path.join(work, 'extracted'), { recursive: true, force: true }); } catch {}
      } else {
        try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
      }
    }
  }
}

export { releaseArtifact };
