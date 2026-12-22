// 公開の実行系（publishing: 配布先への配置、published: Cask の反映）。
// 配布先の操作は backend として外から渡す（実物は gh-backend.ts、test は偽物）。
// 製品の違いは登録値（distribution.release・distribution.cask）だけで表す。
// どちらの工程も、先に配布先を照合してから足りない分だけを行う（二重に公開しない・上書きしない）。

import crypto from 'node:crypto';
import fs from 'node:fs';

import { StageError } from './runner.ts';

const RE = {
  repo: /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/,
  ref: /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/,
  tag: /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/,
  file: /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/,
};
// 検証の配布が書いてはならない branch（安定版の Cask の置き場）。
const STABLE_BRANCHES = ['main', 'master'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, re) => typeof v === 'string' && re.test(v) && !v.includes('..');

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/** 登録値から、この版の配布の計画を作る。不正な登録は、外へ何も出す前に止める。 */
export function planOf(ctx, code = 'publish-failed') {
  const fail = (m) => new StageError(code, `配布の登録値が不正: ${m}`, { step: 'config', resumable: false });
  const d = ctx.project.distribution ?? {};
  const stable = d.channel === 'stable';
  const r = d.release;
  const c = d.cask;
  // 配布物の置き場は、release の asset（release）か、repository の branch の file（files）の片方だけ。
  const f = d.files;
  if (f !== undefined && r !== undefined) throw fail('release と files は片方だけ');
  let release = null;
  let files = null;
  if (f !== undefined) {
    if (!isObj(f) || !str(f.repo, RE.repo)) throw fail('files.repo');
    if (!str(f.branch, RE.ref)) throw fail('files.branch');
    if (!str(f.dir, RE.file)) throw fail('files.dir');
    if (!stable && STABLE_BRANCHES.includes(f.branch)) throw fail('検証の配布は安定版の branch へ書かない');
    files = { repo: f.repo, branch: f.branch, dir: f.dir };
  } else {
    if (!isObj(r) || !str(r.repo, RE.repo)) throw fail('release.repo');
    const tag = String(r.tag ?? 'v{version}').replaceAll('{version}', ctx.job.version);
    if (!str(tag, RE.tag)) throw fail('release.tag');
    if (r.target !== undefined && !str(r.target, RE.ref)) throw fail('release.target');
    const prerelease = r.prerelease === undefined ? !stable : r.prerelease === true;
    if (!stable && !prerelease) throw fail('検証の配布は prerelease だけ');
    release = { repo: r.repo, tag, prerelease, target: r.target ?? null };
  }
  if (!isObj(c) || !str(c.repo, RE.repo)) throw fail('cask.repo');
  if (!str(c.branch, RE.ref)) throw fail('cask.branch');
  if (!str(c.path, RE.file)) throw fail('cask.path');
  if (typeof c.template !== 'string' || !c.template.includes('{{sha256}}') || !c.template.includes('{{version}}')) throw fail('cask.template');
  if (!stable && STABLE_BRANCHES.includes(c.branch)) throw fail('検証の配布は安定版の branch へ書かない');
  return {
    channel: typeof d.channel === 'string' ? d.channel : 'verification',
    release,
    files,
    cask: { repo: c.repo, branch: c.branch, path: c.path, template: c.template },
  };
}

/** Cask の本文。置き換えるのは {{version}}・{{sha256}}・{{url}} だけ（Ruby の #{version} には触れない）。 */
export function renderCask(template, vars) {
  return template.replace(/\{\{(version|sha256|url)\}\}/g, (_, k) => vars[k]);
}

export function createPublishers({ backend, locate }) {
  // backend の誤りを工程の誤りにする。資格の不足は、ほかの経路へ回さずにそのまま止める。
  async function call(code, step, fn) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof StageError) throw e;
      throw new StageError(e && e.credential ? 'publish-credential-unavailable' : code, (e && e.message) || '配布先の操作が失敗', { step, resumable: true });
    }
  }

  async function artifactOf(ctx, a) {
    // a は台帳の成果物の 1 件
    if (!a) throw new StageError('publish-failed', '検証済みの成果物が無い', { step: 'artifact', resumable: false });
    const file = locate(ctx, a.name);
    let size = -1;
    try {
      size = fs.statSync(file).size;
    } catch {
      // 下で止める
    }
    if (size !== a.bytes || (await sha256File(file)) !== a.sha256) throw new StageError('publish-failed', '検証済みの成果物が台帳と違う', { step: 'artifact', resumable: false });
    return { ...a, file };
  }

  /** 配布物を、配布先の repository の branch に file として置く。同じ場所に物があれば照合だけで、上書きしない。 */
  async function placeFile(ctx, plan, art) {
    const { repo, branch, dir } = plan.files;
    const file = `${dir}/${art.name}`;
    const o = { signal: ctx.signal };
    let got = await call('publish-failed', 'file-read', () => backend.fetchFileSha256(repo, branch, file, o));
    if (got === null) {
      if (ctx.job.distribution?.reconciled?.assets === 'match') throw new StageError('publish-failed', '台帳では配置済みの物が配布先に無い', { step: 'reconcile', resumable: false });
      await call('publish-failed', 'file-put', () => backend.putBinaryFile(repo, branch, file, art.file, { message: `${ctx.projectId} ${ctx.job.version}（${plan.channel}）: ${art.name}` }, o));
      got = await call('publish-failed', 'file-verify', () => backend.fetchFileSha256(repo, branch, file, o));
      if (got === null) throw new StageError('publish-failed', '置いた物が配布先に無い', { step: 'file-verify', resumable: true });
      if (got !== art.sha256) throw new StageError('publish-failed', '置いた物の hash が成果物と違う', { step: 'file-verify', resumable: false });
    } else if (got !== art.sha256) {
      throw new StageError('distribution-conflict', '同じ場所に内容の違う物が既にある（上書きしない）', { step: 'file-conflict', resumable: false });
    }
    const ref = `ref_${crypto.createHash('sha256').update(`${repo}@${branch}/${file}`).digest('hex').slice(0, 12)}`;
    return { distribution: { channel: plan.channel, reconciled: { assets: 'match' }, urls: [], ref } };
  }

  return {
    /** release を照合して無ければ作り、asset を照合して無ければ置く。置いた後に hash を読み戻す。 */
    async publishing(ctx) {
      const plan = planOf(ctx, 'publish-failed');
      // 成果物は複数あり得る（先頭が Cask の指す物）。全部を台帳と照合してから、順に置く。
      const list = Array.isArray(ctx.job.artifacts) ? ctx.job.artifacts : [];
      if (list.length === 0 || new Set(list.map((a) => a && a.name)).size !== list.length) throw new StageError('publish-failed', '検証済みの成果物が無い', { step: 'artifact', resumable: false });
      const arts = [];
      for (const a of list) arts.push(await artifactOf(ctx, a));
      const art = arts[0];
      if (plan.files) {
        const placed = [];
        for (const a of arts) placed.push(await placeFile(ctx, plan, a));
        return placed[0];
      }
      const { repo, tag, prerelease, target } = plan.release;
      const o = { signal: ctx.signal };
      let rel = await call('publish-failed', 'release-read', () => backend.getRelease(repo, tag, o));
      if (!rel) {
        if (ctx.job.distribution?.reconciled?.release === 'present') throw new StageError('publish-failed', '台帳では作成済みの release が配布先に無い', { step: 'reconcile', resumable: false });
        await call('publish-failed', 'release-create', () => backend.createRelease(repo, tag, { prerelease, target, title: `${ctx.projectId} ${ctx.job.version}（${plan.channel}）` }, o));
        rel = await call('publish-failed', 'release-read', () => backend.getRelease(repo, tag, o));
        if (!rel) throw new StageError('publish-failed', '作った release が読めない', { step: 'release-read', resumable: true });
      }
      if (rel.draft || rel.prerelease !== prerelease) throw new StageError('distribution-conflict', '既にある release の種別が登録と違う（触れない）', { step: 'release-conflict', resumable: false });
      ctx.save({ distribution: { reconciled: { release: 'present' } } });

      const urls = [];
      for (const art of arts) {
      let asset = rel.assets.find((x) => x.name === art.name);
      if (asset) {
        const got = await call('publish-failed', 'asset-read', () => backend.assetSha256(repo, tag, asset, o));
        if (got !== art.sha256) throw new StageError('distribution-conflict', '同じ名前で内容の違う asset が既にある（上書きしない）', { step: 'asset-conflict', resumable: false });
      } else {
        await call('publish-failed', 'asset-upload', () => backend.uploadAsset(repo, tag, art.file, o));
        rel = await call('publish-failed', 'release-read', () => backend.getRelease(repo, tag, o));
        asset = rel ? rel.assets.find((x) => x.name === art.name) : null;
        if (!asset) throw new StageError('publish-failed', '置いた asset が配布先に無い', { step: 'asset-verify', resumable: true });
        const got = await call('publish-failed', 'asset-read', () => backend.assetSha256(repo, tag, asset, o));
        if (got !== art.sha256) throw new StageError('publish-failed', '置いた asset の hash が成果物と違う', { step: 'asset-verify', resumable: false });
      }
      if (asset.url) urls.push(asset.url);
      }
      const ref = `ref_${crypto.createHash('sha256').update(`${repo}@${tag}/${art.name}`).digest('hex').slice(0, 12)}`;
      return { distribution: { channel: plan.channel, reconciled: { release: 'present', assets: 'match' }, urls, ref } };
    },

    /** Cask を照合し、違う時だけ書く。書いた後に読み戻し、最後に公開物を取り直して hash を照合する。 */
    async published(ctx) {
      const plan = planOf(ctx, 'cask-update-failed');
      const art = Array.isArray(ctx.job.artifacts) ? ctx.job.artifacts[0] : null;
      const d = ctx.job.distribution ?? {};
      if (!art || d.reconciled?.assets !== 'match') throw new StageError('cask-update-failed', '配置の照合が済んでいない', { step: 'reconcile', resumable: true });
      const url = Array.isArray(d.urls) ? d.urls[0] : undefined;
      if (plan.cask.template.includes('{{url}}') && !url) throw new StageError('cask-update-failed', '配置した物の URL が無い', { step: 'reconcile', resumable: true });
      const want = renderCask(plan.cask.template, { version: ctx.job.version, sha256: art.sha256, url });
      const { repo, branch, path: file } = plan.cask;
      const o = { signal: ctx.signal };
      const cur = await call('cask-update-failed', 'cask-read', () => backend.getFile(repo, branch, file, o));
      if (!cur || cur.content !== want) {
        await call('cask-update-failed', 'cask', () => backend.putFile(repo, branch, file, want, { sha: cur ? cur.sha : null, message: `${ctx.projectId} ${ctx.job.version}（${plan.channel}）` }, o));
        const now = await call('cask-update-failed', 'cask-read', () => backend.getFile(repo, branch, file, o));
        if (!now || now.content !== want) throw new StageError('cask-update-failed', '書いた Cask が読み戻しと違う', { step: 'cask-verify', resumable: true });
      }
      ctx.save({ distribution: { reconciled: { cask: 'match' } } });
      // 先頭のほかの成果物（更新アセットなど）も、同じように取り直して照合する。
      for (const x of ctx.job.artifacts.slice(1)) {
        const g = await call('fetch-verify-failed', 'fetch', () => (plan.files ? backend.fetchFileSha256(plan.files.repo, plan.files.branch, `${plan.files.dir}/${x.name}`, o) : backend.fetchSha256(plan.release.repo, plan.release.tag, x.name, o)));
        if (g !== x.sha256) throw new StageError('fetch-verify-failed', '公開物を取り直した hash が成果物と違う', { step: 'fetch-verify', resumable: false });
      }
      // 公開物を配布先から取り直し、検証済みの成果物と同じ hash かを確かめる（API の digest には頼らない）。
      const got = await call('fetch-verify-failed', 'fetch', () => (plan.files ? backend.fetchFileSha256(plan.files.repo, plan.files.branch, `${plan.files.dir}/${art.name}`, o) : backend.fetchSha256(plan.release.repo, plan.release.tag, art.name, o)));
      if (got !== art.sha256) throw new StageError('fetch-verify-failed', '公開物を取り直した hash が成果物と違う', { step: 'fetch-verify', resumable: false });
      return { distribution: { reconciled: { cask: 'match', fetch: 'match' } } };
    },
  };
}
