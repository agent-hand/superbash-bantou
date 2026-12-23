// ジョブの実行。署名機の上では直列。工程ごとに台帳へ状態を書き、止まったら工程と blocker を残す。
// 工程の実行系（署名・検証・公開）は外から登録する。登録が無い工程は、通さずに明示の誤りで止める。

import crypto from 'node:crypto';
import fs from 'node:fs';

import { redactLine } from './redact.ts';
import { resolveProject } from './config.ts';

export const STAGES = Object.freeze({
  verify: ['validating', 'building', 'signing', 'verifying'],
  publish: ['validating', 'building', 'signing', 'verifying', 'publishing', 'published'],
});

// 実行系が登録されていない時の誤り（ほかの方式へ落とさない・迂回しない）。
const MISSING = { building: 'build-failed', signing: 'signing-key-unavailable', verifying: 'signature-mismatch', publishing: 'publish-credential-unavailable', published: 'cask-update-failed' };
// 実行系が分類しなかった誤りの、工程ごとの code。
const GENERIC = { validating: 'archive-invalid', building: 'build-failed', signing: 'signing-failed', verifying: 'signature-mismatch', publishing: 'publish-failed', published: 'cask-update-failed' };

export class StageError extends Error {
  constructor(code, message, { step = null, resumable = true } = {}) {
    super(message);
    this.code = code;
    this.step = step;
    this.resumable = resumable;
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/** 入力の束縛の検査: 保管した物が、受付で確定した大きさ・hash のままか。 */
async function checkBinding(ctx) {
  const { input } = ctx;
  if (!input.path) throw new StageError('archive-invalid', '確定した入力が無い', { resumable: false });
  let size;
  try {
    size = fs.statSync(input.path).size;
  } catch {
    throw new StageError('archive-invalid', '保管した入力が無い', { resumable: false });
  }
  if (size !== input.bytes || (await sha256File(input.path)) !== input.sha256) throw new StageError('archive-invalid', '保管した入力が受付と違う', { resumable: false });
}

export function createRunner({ config, store, executors = {} }) {
  let loop = null;
  let stopped = false;
  let current = null; // { id, stage, abort }

  function save(id, patch) {
    if (stopped || !patch) return;
    const j = store.getJob(id);
    const out = {};
    if (patch.signing) out.signing = { ...(j.signing ?? {}), ...patch.signing };
    if (Array.isArray(patch.artifacts)) out.artifacts = patch.artifacts;
    if (patch.distribution) out.distribution = { ...(j.distribution ?? {}), ...patch.distribution, reconciled: { ...(j.distribution?.reconciled ?? {}), ...(patch.distribution.reconciled ?? {}) } };
    if (Object.keys(out).length) store.updateJob(id, out);
  }

  async function runJob(queued) {
    const order = STAGES[queued.mode];
    const project = resolveProject(config, queued.project, queued.principal);
    const upload = queued.upload_id ? store.getUpload(queued.upload_id) : null;
    const input = { kind: queued.kind, sha256: queued.input_sha256, bytes: queued.input_bytes, path: upload && upload.state === 'finalized' ? upload.path : null, commit: queued.commit_id };
    for (let i = Math.max(0, order.indexOf(queued.resume_stage ?? '')); i < order.length; i++) {
      const stage = order[i];
      const abort = new AbortController();
      current = { id: queued.id, stage, abort };
      store.updateJob(queued.id, { state: stage, stage, resume_stage: null, error_code: null, error: null, blocker: null });
      try {
        if (!project) throw new StageError('project-unknown', '製品の登録が無くなった', { resumable: true });
        // 未登録の製品は公開しない（受付でも拒むが、台帳に行があっても工程を通さない）。
        if (project.unregistered && queued.mode === 'publish') throw new StageError('forbidden', '未登録の製品は公開できない', { resumable: false });
        const ctx = {
          job: store.getJob(queued.id),
          projectId: queued.project,
          project,
          input,
          signal: abort.signal,
          evidence: queued.mode === 'publish' ? store.findJob(queued.project, queued.version, 'verify', queued.input_key) : null,
          save: (patch) => save(queued.id, patch),
        };
        if (stage === 'validating') await checkBinding(ctx);
        const exec = executors[stage];
        if (exec) save(queued.id, await exec(ctx));
        else if (stage === 'building' && queued.kind !== 'source-archive') {
          // 成果物の受付では通過するだけ
        } else if (stage !== 'validating') throw new StageError(MISSING[stage], 'この工程の実行系が登録されていない');
      } catch (e) {
        if (stopped) return;
        const known = e instanceof StageError;
        store.updateJob(queued.id, { state: 'failed', stage, error_code: known ? e.code : GENERIC[stage], error: redactLine(e && e.message), blocker: { stage, step: known ? e.step : null, resumable: known ? e.resumable : true } });
        store.audit(queued.principal, 'job-failed', queued.id, { stage, error_code: known ? e.code : GENERIC[stage] });
        current = null;
        return;
      }
      if (stopped) return;
    }
    store.updateJob(queued.id, { state: 'succeeded', error_code: null, error: null, blocker: null });
    store.audit(queued.principal, 'job-succeeded', queued.id, { mode: queued.mode });
    current = null;
  }

  return {
    /** 前の起動で途中だった物を、止まった工程から続ける形で待ちへ戻す。 */
    recover() {
      for (const j of store.unfinishedJobs()) {
        store.updateJob(j.id, { state: 'queued', resume_stage: j.stage, error_code: null, error: null, blocker: null });
        store.audit(j.principal, 'job-recovered', j.id, { from: j.stage });
      }
    },
    wake() {
      if (stopped || loop) return;
      loop = (async () => {
        await null; // 同期で終わると、finally の後に loop へ代入されて残り続ける
        try {
          for (;;) {
            if (stopped) break;
            const j = store.nextQueued();
            if (!j) break;
            await runJob(j);
          }
        } catch (e) {
          process.stderr.write(`release-service: runner: ${redactLine(e && e.message)}\n`);
        } finally {
          loop = null;
        }
      })();
    },
    /** 待ちが空になるまで待つ（test 用）。 */
    async idle() {
      while (loop) await loop;
    },
    /** 止めてよいかの材料。待ち・実行中のジョブがあるか、待ちを捌いている最中なら busy。 */
    activity: () => ({ busy: loop !== null || store.jobsPending() > 0 }),
    /** 止める。走っている工程は中断として残し、次の起動で続ける。 */
    stop() {
      if (stopped) return;
      if (current) {
        store.updateJob(current.id, { state: 'failed', stage: current.stage, error_code: 'interrupted', error: 'サービスの停止で中断', blocker: { stage: current.stage, step: null, resumable: true } });
        current.abort.abort();
      }
      stopped = true;
    },
  };
}
