'use strict';
// 公開の実行系（service/src/publishers.ts）。配布先は偽物（実物の gh は使わない・外へ出さない）。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { makeTmp, rmTmp } = require('./helpers/env');
const { createPublishers, renderCask } = require('../service/src/publishers.ts');
const { StageError } = require('../service/src/runner.ts');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const TEMPLATE = 'cask "demo" do\n  version "{{version}}"\n  sha256 "{{sha256}}"\n  url "{{url}}"\n  name "Demo #{version}"\nend\n';
const dist = (over = {}) => ({
  channel: 'verification', visibility: 'public', returnUrls: true,
  release: { repo: 'acme/demo', tag: 'v{version}-verify' },
  cask: { repo: 'acme/homebrew-tap', branch: 'verification', path: 'Casks/demo.rb', template: TEMPLATE },
  ...over,
});

function fakeBackend(log, state = { releases: {}, files: {} }) {
  const key = (repo, tag) => `${repo}@${tag}`;
  return {
    state,
    async getRelease(repo, tag) {
      const r = state.releases[key(repo, tag)];
      return r ? { draft: r.draft === true, prerelease: r.prerelease, assets: Object.entries(r.assets).map(([name, a]) => ({ name, size: a.bytes, sha: a.sha, url: `https://dist.example.invalid/${repo}/${tag}/${name}` })) } : null;
    },
    async createRelease(repo, tag, o) {
      log.push('create');
      state.releases[key(repo, tag)] = { prerelease: o.prerelease, assets: {} };
    },
    async uploadAsset(repo, tag, file) {
      log.push('upload');
      const b = fs.readFileSync(file);
      state.releases[key(repo, tag)].assets[path.basename(file)] = { sha: sha(b), bytes: b.length };
    },
    async assetSha256(repo, tag, asset) {
      return asset.sha;
    },
    async fetchSha256(repo, tag, name) {
      log.push('fetch');
      return state.fetched ?? state.releases[key(repo, tag)]?.assets[name]?.sha ?? null;
    },
    async getFile(repo, branch, p) {
      const f = state.files[`${repo}@${branch}:${p}`];
      return f === undefined ? null : { sha: sha(f), content: f };
    },
    async putFile(repo, branch, p, content) {
      log.push(`put:${branch}`);
      state.files[`${repo}@${branch}:${p}`] = content;
    },
    async fetchFileSha256(repo, branch, p) {
      log.push('fetch-file');
      const f = (state.blobs ?? {})[`${repo}@${branch}:${p}`];
      return f === undefined ? null : f;
    },
    async putBinaryFile(repo, branch, p, file) {
      log.push(`put-file:${branch}`);
      state.blobs = state.blobs ?? {};
      state.blobs[`${repo}@${branch}:${p}`] = state.corrupt ? 'x'.repeat(64) : sha(fs.readFileSync(file));
    },
  };
}

/** 成果物 1 つと、runner と同じ形で保存を重ねる job。 */
function setup(distribution = dist()) {
  const dir = makeTmp('rpub-');
  const body = Buffer.from('signed-zip-1');
  const name = 'demo-1.2.3-signed.zip';
  fs.writeFileSync(path.join(dir, name), body);
  const job = { version: '1.2.3', mode: 'publish', artifacts: [{ name, sha256: sha(body), bytes: body.length }], distribution: null };
  const project = { distribution };
  const merge = (p) => {
    if (p && p.distribution) job.distribution = { ...(job.distribution ?? {}), ...p.distribution, reconciled: { ...(job.distribution?.reconciled ?? {}), ...(p.distribution.reconciled ?? {}) } };
  };
  const run = async (ex, stage) => merge(await ex[stage]({ job: structuredClone(job), projectId: 'demo', project, save: merge, signal: new AbortController().signal }));
  return { dir, job, body, name, run, locate: (ctx, n) => path.join(dir, n) };
}

async function fails(p, code, step, resumable) {
  await assert.rejects(p, (e) => {
    assert.ok(e instanceof StageError, String(e));
    assert.deepEqual([e.code, e.step, e.resumable], [code, step, resumable]);
    return true;
  });
}

test('公開: prerelease に 1 回だけ置き、検証用の branch の Cask を書く。やり直しても二重に置かない', async () => {
  const s = setup();
  const log = [];
  try {
    const backend = fakeBackend(log);
    const ex = createPublishers({ backend, locate: s.locate });
    await s.run(ex, 'publishing');
    await s.run(ex, 'published');
    assert.deepEqual(log, ['create', 'upload', 'fetch', 'put:verification']);
    assert.equal(backend.state.releases['acme/demo@v1.2.3-verify'].prerelease, true);
    assert.deepEqual(s.job.distribution.reconciled, { release: 'present', assets: 'match', cask: 'match', fetch: 'match' });
    assert.deepEqual(s.job.distribution.urls, [`https://dist.example.invalid/acme/demo/v1.2.3-verify/${s.name}`]);
    assert.match(s.job.distribution.ref, /^ref_[0-9a-f]{12}$/);
    const cask = backend.state.files['acme/homebrew-tap@verification:Casks/demo.rb'];
    assert.ok(cask.includes('version "1.2.3"') && cask.includes(`sha256 "${sha(s.body)}"`) && cask.includes('name "Demo #{version}"'));
    assert.equal(Object.keys(backend.state.files).some((k) => k.includes('@main:')), false);
    await s.run(ex, 'publishing');
    await s.run(ex, 'published');
    // やり直しで増えるのは、取り直しての照合（読み取り）だけ
    assert.deepEqual(log, ['create', 'upload', 'fetch', 'put:verification', 'fetch']);
  } finally {
    rmTmp(s.dir);
  }
});

test('公開: release を作った直後に止まっても、照合して asset だけを置く', async () => {
  const s = setup();
  const log = [];
  try {
    const backend = fakeBackend(log, { releases: { 'acme/demo@v1.2.3-verify': { prerelease: true, assets: {} } }, files: {} });
    await s.run(createPublishers({ backend, locate: s.locate }), 'publishing');
    assert.deepEqual(log, ['upload']);
  } finally {
    rmTmp(s.dir);
  }
});

test('公開: 同じ名前で内容の違う asset・正式の release・台帳と違う成果物には触れずに止まる', async () => {
  const s = setup();
  const log = [];
  try {
    let backend = fakeBackend(log, { releases: { 'acme/demo@v1.2.3-verify': { prerelease: true, assets: { [s.name]: { sha: sha('other'), bytes: 5 } } } }, files: {} });
    await fails(s.run(createPublishers({ backend, locate: s.locate }), 'publishing'), 'distribution-conflict', 'asset-conflict', false);
    backend = fakeBackend(log, { releases: { 'acme/demo@v1.2.3-verify': { prerelease: false, assets: {} } }, files: {} });
    await fails(s.run(createPublishers({ backend, locate: s.locate }), 'publishing'), 'distribution-conflict', 'release-conflict', false);
    fs.writeFileSync(path.join(s.dir, s.name), 'signed-zip-!');
    await fails(s.run(createPublishers({ backend: fakeBackend(log), locate: s.locate }), 'publishing'), 'publish-failed', 'artifact', false);
    assert.deepEqual(log, []);
  } finally {
    rmTmp(s.dir);
  }
});

test('公開: 検証の配布は、安定版の branch・正式の release を指す登録では何もしない', async () => {
  const log = [];
  for (const d of [dist({ cask: { ...dist().cask, branch: 'main' } }), dist({ release: { repo: 'acme/demo', prerelease: false } }), dist({ release: { repo: 'acme/demo', tag: '--delete' } }), dist({ cask: undefined })]) {
    const s = setup(d);
    try {
      const ex = createPublishers({ backend: fakeBackend(log), locate: s.locate });
      await fails(s.run(ex, 'publishing'), 'publish-failed', 'config', false);
      await fails(s.run(ex, 'published'), 'cask-update-failed', 'config', false);
    } finally {
      rmTmp(s.dir);
    }
  }
  assert.deepEqual(log, []);
});

test('公開: 資格の不足はそのまま止め、配置の前に Cask は書かない', async () => {
  const s = setup();
  const log = [];
  try {
    const backend = fakeBackend(log);
    backend.createRelease = async () => {
      throw Object.assign(new Error('release の作成が失敗: HTTP 403'), { credential: true });
    };
    const ex = createPublishers({ backend, locate: s.locate });
    await fails(s.run(ex, 'publishing'), 'publish-credential-unavailable', 'release-create', true);
    await fails(s.run(ex, 'published'), 'cask-update-failed', 'reconcile', true);
    assert.deepEqual(log, []);
  } finally {
    rmTmp(s.dir);
  }
});

test('公開: 取り直した hash が違えば fetch-verify-failed で止まり、Cask は書かない', async () => {
  const s = setup();
  const log = [];
  try {
    const backend = fakeBackend(log);
    const ex = createPublishers({ backend, locate: s.locate });
    await s.run(ex, 'publishing');
    backend.state.fetched = sha('tampered');
    await fails(s.run(ex, 'published'), 'fetch-verify-failed', 'fetch-verify', false);
    assert.deepEqual(s.job.distribution.reconciled, { release: 'present', assets: 'match' });
    // 照合が通らないうちは Cask に触れない
    assert.equal(log.some((x) => x.startsWith('put:')), false);
    assert.equal(Object.keys(backend.state.files).some((k) => k.includes('Casks/')), false);
  } finally {
    rmTmp(s.dir);
  }
});

test('Cask: 置き換えるのは {{version}}・{{sha256}}・{{url}} だけ', () => {
  assert.equal(renderCask('v={{version}} s={{sha256}} u={{url}} r=#{version} x={{other}}', { version: '1', sha256: 'ab', url: 'https://x.invalid/a' }), 'v=1 s=ab u=https://x.invalid/a r=#{version} x={{other}}');
});

// 配布物を release の asset ではなく、repository の branch の file として置く製品（tap の中の物を Cask が指す形）。
const FILE_TEMPLATE = 'cask "demo" do\n  version "{{version}}"\n  sha256 "{{sha256}}"\n  url "file://#{Tap.fetch("acme", "tap").path}/dist/demo-#{version}-signed.zip"\nend\n';
const fileDist = (over = {}) => ({
  channel: 'verification', visibility: 'private', returnUrls: false,
  files: { repo: 'acme/homebrew-tap', branch: 'verification', dir: 'dist' },
  cask: { repo: 'acme/homebrew-tap', branch: 'verification', path: 'Casks/demo.rb', template: FILE_TEMPLATE },
  ...over,
});
const BLOB = 'acme/homebrew-tap@verification:dist/';

test('配置（files）: 配布物を検証用 branch の file として置き、Cask を書き、取り直して照合する。やり直しても置き直さない', async () => {
  const log = [];
  const backend = fakeBackend(log);
  const s = setup(fileDist());
  try {
    const ex = createPublishers({ backend, locate: s.locate });
    await s.run(ex, 'publishing');
    assert.deepEqual(s.job.distribution.urls, []);
    assert.match(s.job.distribution.ref, /^ref_[0-9a-f]{12}$/);
    assert.equal(backend.state.blobs[BLOB + s.name], sha(s.body));
    await s.run(ex, 'published');
    assert.deepEqual(s.job.distribution.reconciled, { assets: 'match', cask: 'match', fetch: 'match' });
    assert.ok(backend.state.files['acme/homebrew-tap@verification:Casks/demo.rb'].includes(sha(s.body)));
    assert.deepEqual(log.filter((x) => x.startsWith('put')), ['put-file:verification', 'put:verification']);
    assert.ok(!log.includes('create') && !log.includes('upload'));
    await s.run(ex, 'publishing');
    await s.run(ex, 'published');
    assert.deepEqual(log.filter((x) => x.startsWith('put')), ['put-file:verification', 'put:verification']);
  } finally {
    rmTmp(s.dir);
  }
});

test('配置（files）: 同じ場所に内容の違う物があれば上書きしない。置いた物の hash が違えば止める', async () => {
  const s = setup(fileDist());
  try {
    const log = [];
    const backend = fakeBackend(log, { releases: {}, files: {}, blobs: { [BLOB + s.name]: 'f'.repeat(64) } });
    await fails(s.run(createPublishers({ backend, locate: s.locate }), 'publishing'), 'distribution-conflict', 'file-conflict', false);
    assert.deepEqual(log.filter((x) => x.startsWith('put')), []);
    const b2 = fakeBackend([], { releases: {}, files: {}, corrupt: true });
    await fails(s.run(createPublishers({ backend: b2, locate: s.locate }), 'publishing'), 'publish-failed', 'file-verify', false);
  } finally {
    rmTmp(s.dir);
  }
});

test('配置（files）: 登録値の検査（release と片方だけ・検証は安定版の branch へ書かない・repo と dir の形）', async () => {
  for (const [over, re] of [
    [{ release: { repo: 'acme/demo' } }, /片方だけ/],
    [{ files: { repo: 'acme/homebrew-tap', branch: 'main', dir: 'dist' } }, /安定版の branch/],
    [{ files: { repo: 'acme/homebrew-tap', branch: 'verification', dir: '../dist' } }, /files\.dir/],
    [{ files: { repo: 'acme', branch: 'verification', dir: 'dist' } }, /files\.repo/],
  ]) {
    const s = setup(fileDist(over));
    try {
      const log = [];
      await assert.rejects(s.run(createPublishers({ backend: fakeBackend(log), locate: s.locate }), 'publishing'), (e) => e instanceof StageError && e.step === 'config' && re.test(e.message));
      assert.deepEqual(log, []);
    } finally {
      rmTmp(s.dir);
    }
  }
});
