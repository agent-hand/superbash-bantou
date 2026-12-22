// 受付と照会（prepare-upload・submit・status）。主体は socket で決まり、引数では受けない。
// ここは決めるだけで、署名・公開は走らせない（runner.ts）。

import crypto from 'node:crypto';
import fs from 'node:fs';

import { KINDS, hasHttpsUpload, resolveProject } from './config.ts';
import { stamp } from './redact.ts';
import { hashToken, newId } from './store.ts';

const RE = {
  project: /^[a-z0-9][a-z0-9-]{0,63}$/,
  version: /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/,
  sha256: /^[0-9a-f]{64}$/,
  commit: /^[0-9a-f]{40}$/,
  upload: /^upl_[0-9A-Za-z]{6,40}$/,
  job: /^job_[0-9A-Za-z]{6,40}$/,
  // 成果物の名前は台帳の名前との完全一致でだけ使う（path には使わない）。
  artifact: /^[^\/\\\0]{1,200}$/,
};
const MODES = ['verify', 'publish'];

const no = (error_code, error) => ({ ok: false, error_code, error });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, re) => typeof v === 'string' && re.test(v);
const INVALID = () => no('invalid-request', '要求の形が不正');

/**
 * 受け渡し口の証明書（公開の情報だけ。鍵は読まない）。呼び出し元はこの証明書で接続先を固定する。
 * TLS を service が終端しない設定（upload.tls が無い）では載せない。
 */
function tlsPin(config) {
  const t = config.upload.tls;
  if (!t) return null;
  const x = new crypto.X509Certificate(fs.readFileSync(t.certFile));
  return { cert_pem: x.toString(), cert_sha256: x.fingerprint256.replace(/:/g, '').toLowerCase() };
}

export function createCore({ config, store, now = () => new Date(), wake = () => {} }) {
  // 未登録の製品は、主体ごとの固定ポリシーで解く（署名の方式・identity は引数では受けない）。
  const projectOf = (id, principal) => resolveProject(config, id, principal);
  const pin = tlsPin(config);
  const pinned = pin ? { tls: pin } : {};
  const can = (principal, p, perm) => Object.hasOwn(p.grants, principal) && p.grants[principal].includes(perm);
  // ジョブの参照: 自分のジョブと、管理設定の readAs で読む事を許された主体のジョブ（入口の socket を替えた後も、前の主体の履歴を参照できるようにする。逆向きは許さない）。
  const readAs = isObj(config.readAs) ? config.readAs : {};
  const reads = (principal, owner) => owner === principal || (Object.hasOwn(readAs, principal) && readAs[principal].includes(owner));

  function prepareUpload(principal, a) {
    if (!str(a.project, RE.project) || !str(a.version, RE.version) || !KINDS.includes(a.kind) || !Number.isSafeInteger(a.bytes) || a.bytes <= 0 || !str(a.sha256, RE.sha256)) return INVALID();
    const p = projectOf(a.project, principal);
    if (!p) return no('project-unknown', '登録されていない製品');
    if (!can(principal, p, 'upload')) return no('forbidden', 'この製品へ送る権限が無い');
    if (!p.kinds.includes(a.kind)) return no('kind-not-allowed', 'この製品に登録されていない種類');
    if (!hasHttpsUpload(config)) return no('upload-endpoint-unavailable', 'HTTPS の受け渡し先が登録されていない');
    if (a.bytes > p.maxBytes) return no('upload-too-large', '製品の上限を超える');
    const token = crypto.randomBytes(32).toString('base64url');
    const id = newId('upl');
    const expires_at = stamp(new Date(now().getTime() + config.upload.ttlSeconds * 1000));
    store.createUpload({ id, principal, project: a.project, version: a.version, kind: a.kind, bytes: a.bytes, sha256: a.sha256, token_hash: hashToken(token), expires_at });
    store.audit(principal, 'prepare-upload', id, { project: a.project, version: a.version, kind: a.kind, bytes: a.bytes, sha256: a.sha256 });
    return { ok: true, upload_id: id, expires_at, upload: { method: 'PUT', url: `${config.upload.publicBase}/u/${token}`, headers: { 'Content-Type': 'application/octet-stream' }, ...pinned } };
  }

  /** 確定済みの受付を入力として解く。 */
  function resolveUpload(principal, a) {
    const u = store.getUpload(a.upload_id);
    if (!u || u.principal !== principal || ['rejected', 'expired', 'deleted'].includes(u.state)) return { error: no('upload-not-found', '無い・期限切れ・ほかの主体の upload_id') };
    if (u.state !== 'finalized') {
      if (stamp(now()) >= u.expires_at) return { error: no('upload-not-found', '無い・期限切れ・ほかの主体の upload_id') };
      return { error: no('upload-incomplete', 'まだ確定していない') };
    }
    if (u.project !== a.project || u.version !== a.version) return { error: no('upload-mismatch', '製品・版が受付と違う') };
    return { input: { input_key: `sha256:${u.sha256}`, upload_id: u.id, kind: u.kind, input_sha256: u.sha256, input_bytes: u.bytes } };
  }

  function submit(principal, a) {
    const hasUpload = a.upload_id !== undefined;
    const hasCommit = a.commit !== undefined;
    if (!str(a.project, RE.project) || !str(a.version, RE.version) || !MODES.includes(a.mode) || hasUpload === hasCommit) return INVALID();
    if (hasUpload ? !str(a.upload_id, RE.upload) : !str(a.commit, RE.commit)) return INVALID();
    const p = projectOf(a.project, principal);
    if (!p) return no('project-unknown', '登録されていない製品');
    if (!can(principal, p, a.mode)) return no('forbidden', `この製品の ${a.mode} の権限が無い`);
    // 登録済みの Git の入力は、repo と許す ref の登録と照合の実行系が入るまで受け付けない。
    if (hasCommit) return no('commit-not-allowed', '登録済みの repo・許した ref に無い commit');
    const r = resolveUpload(principal, a);
    if (r.error) return r.error;
    const { input } = r;
    // 未登録の製品は名前を主体ごとに分ける。同じ名前・同じ版・同じ入力でも、ほかの主体のジョブとは別の物として扱う（台帳の一意の鍵に主体を含める）。
    if (p.unregistered) input.input_key = `${input.input_key}@${principal}`;
    if (!p.kinds.includes(input.kind)) return no('kind-not-allowed', 'この製品に登録されていない種類');

    const existing = store.findJob(a.project, a.version, a.mode, input.input_key);
    if (existing) {
      if (!reads(principal, existing.principal)) return no('forbidden', '同じ入力のジョブを別の主体が持っている');
      let state = existing.state;
      if (state === 'failed' && existing.blocker && existing.blocker.resumable) {
        // 済んでいない工程だけを続ける。
        store.updateJob(existing.id, { state: 'queued', resume_stage: existing.blocker.stage, error_code: null, error: null, blocker: null });
        store.audit(principal, 'resume', existing.id, { from: existing.blocker.stage });
        state = 'queued';
        wake();
      }
      return { ok: true, job_id: existing.id, state, deduplicated: true };
    }
    // 同じ版で入力が違う物。失敗して外へ出ていない物（公開の工程に入っていない failed）だけは、直した入力での出し直しを許す。
    const conflict = store.jobsOfVersion(a.project, a.version).some((j) => (!p.unregistered || j.principal === principal) && j.input_key !== input.input_key && (j.state !== 'failed' || ['publishing', 'published'].includes(j.stage)));
    if (conflict) return no('version-input-conflict', '同じ版で入力の hash が違う');
    if (a.mode === 'publish') {
      const verified = store.findJob(a.project, a.version, 'verify', input.input_key);
      if (!verified || verified.state !== 'succeeded') return no('verify-required', '同じ hash の verify の合格が無い');
    }
    const id = newId('job');
    store.insertJob({ id, principal, project: a.project, version: a.version, mode: a.mode, ...input });
    store.audit(principal, 'submit', id, { project: a.project, version: a.version, mode: a.mode, input_key: input.input_key });
    wake();
    return { ok: true, job_id: id, state: 'queued', deduplicated: false };
  }

  function status(principal, a) {
    if (!str(a.job_id, RE.job)) return INVALID();
    const j = store.getJob(a.job_id);
    if (!j || !reads(principal, j.principal)) return no('job-not-found', '無い、またはほかの主体のジョブ');
    const p = projectOf(j.project, j.principal);
    const out = { ok: true, job_id: j.id, project: j.project, version: j.version, mode: j.mode, state: j.state };
    if (j.stage) out.stage = j.stage;
    if (j.state === 'failed') {
      out.error_code = j.error_code;
      out.error = j.error;
      if (j.blocker) out.blocker = j.blocker;
    }
    out.input = j.commit_id ? { kind: j.kind, commit: j.commit_id } : { kind: j.kind, sha256: j.input_sha256, bytes: j.input_bytes };
    if (j.signing) out.signing = j.signing;
    out.artifacts = j.artifacts ?? [];
    if (j.distribution) {
      const d = j.distribution;
      // URL は「返してよい」と登録した製品だけ。ほかは伏せた参照 ID だけ。
      const allow = p ? p.distribution.returnUrls : false;
      out.distribution = { channel: d.channel ?? p?.distribution.channel, visibility: d.visibility ?? p?.distribution.visibility ?? 'private', reconciled: d.reconciled ?? {}, urls: allow && Array.isArray(d.urls) ? d.urls : [] };
      if (!allow && d.ref) out.distribution.ref = d.ref;
    }
    out.timestamps = { queued_at: j.queued_at, updated_at: j.updated_at };
    return out;
  }

  /**
   * 署名済み成果物の取得口を 1 つ発行する。succeeded のジョブの、台帳にある名前の物だけ。
   * token は期限つき・1 回限り。同じジョブ・同じ名前で発行し直すと、古い未使用の token は無効になる。
   */
  function prepareDownload(principal, a) {
    if (!str(a.job_id, RE.job) || (a.name !== undefined && !str(a.name, RE.artifact))) return INVALID();
    const j = store.getJob(a.job_id);
    if (!j || !reads(principal, j.principal)) return no('job-not-found', '無い、またはほかの主体のジョブ');
    if (j.state !== 'succeeded') return no('job-not-succeeded', '完了（succeeded）したジョブの成果物だけ取得できる');
    const arts = j.artifacts ?? [];
    if (a.name === undefined && arts.length !== 1) return no('artifact-not-found', '成果物が 1 つでない時は name を渡す');
    const art = a.name === undefined ? arts[0] : arts.find((x) => x.name === a.name);
    if (!art) return no('artifact-not-found', 'このジョブに無い成果物');
    if (!hasHttpsUpload(config)) return no('upload-endpoint-unavailable', 'HTTPS の受け渡し先が登録されていない');
    const token = crypto.randomBytes(32).toString('base64url');
    const id = newId('dl');
    const expires_at = stamp(new Date(now().getTime() + config.upload.ttlSeconds * 1000));
    store.createDownload({ id, principal, job_id: j.id, name: art.name, token_hash: hashToken(token), expires_at });
    store.audit(principal, 'prepare-download', id, { job_id: j.id, name: art.name });
    return { ok: true, download_id: id, expires_at, artifact: { name: art.name, sha256: art.sha256, bytes: art.bytes }, download: { method: 'GET', url: `${config.upload.publicBase}/d/${token}`, ...pinned } };
  }

  const OPS = { 'prepare-upload': prepareUpload, 'prepare-download': prepareDownload, submit, status };

  /** socket ごとの主体（未登録は null）と、1 行の要求から、1 つの応答を作る。 */
  function handle(principal, req) {
    try {
      if (!isObj(req) || req.v !== 1 || typeof req.op !== 'string' || !Object.hasOwn(OPS, req.op) || !isObj(req.args)) return INVALID();
      if (principal === null || principal === undefined) return no('principal-unknown', '入口の主体が登録されていない');
      return OPS[req.op](principal, req.args);
    } catch {
      return no('service-unavailable', 'サービスの内部の誤り');
    }
  }

  return { handle };
}
