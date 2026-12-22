// 配布先の操作の実物: host の gh を引数の配列で起動する（shell を通さない）。
// 認証は、サービスの user の gh の認証をそのまま使う。token は読まない・引数や環境に載せない・返さない。

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

class BackendError extends Error {
  constructor(message, credential = false) {
    super(message);
    this.credential = credential;
  }
}

function isExec(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

const firstLine = (s) => String(s || '').split('\n').map((x) => x.trim()).find((x) => x !== '') || '';

export function createGhBackend({ env = process.env } = {}) {
  const bin = [env.RELEASE_SERVICE_GH, '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].find((p) => typeof p === 'string' && path.isAbsolute(p) && isExec(p)) ?? null;
  const childEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: env.HOME ?? '', GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' };

  function gh(args, { signal, timeout = 120_000, input, cwd } = {}) {
    if (!bin) return Promise.reject(new BackendError('gh が無い', true));
    return new Promise((resolve) => {
      const child = execFile(bin, args, { env: childEnv, cwd, signal, timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ ok: !error, stdout: stdout || '', stderr: stderr || '' }));
      if (child.stdin) child.stdin.end(input ?? '');
    });
  }
  // 出力を bytes のまま受ける（配布物の取り直し用）。
  function ghBytes(args, { signal, timeout = 1_800_000 } = {}) {
    if (!bin) return Promise.reject(new BackendError('gh が無い', true));
    return new Promise((resolve) => {
      const child = execFile(bin, args, { env: childEnv, signal, timeout, maxBuffer: 512 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => resolve({ ok: !error, stdout: stdout ?? Buffer.alloc(0), stderr: String(stderr ?? '') }));
      if (child.stdin) child.stdin.end();
    });
  }
  const notFound = (r) => /HTTP 404/.test(r.stderr);
  function fail(r, what) {
    const credential = /HTTP 40[13]|gh auth login|authentication|credentials/i.test(r.stderr);
    return new BackendError(`${what}が失敗: ${firstLine(r.stderr) || 'gh が異常終了'}`, credential);
  }

  return {
    async getRelease(repo, tag, o = {}) {
      const r = await gh(['api', `repos/${repo}/releases/tags/${tag}`], o);
      if (!r.ok) {
        if (notFound(r)) return null;
        throw fail(r, 'release の読み取り');
      }
      const j = JSON.parse(r.stdout);
      return { draft: j.draft === true, prerelease: j.prerelease === true, assets: (j.assets ?? []).filter((a) => a.state === undefined || a.state === 'uploaded').map((a) => ({ name: a.name, size: a.size, digest: a.digest ?? null, url: a.browser_download_url ?? null })) };
    },

    async createRelease(repo, tag, { prerelease, target, title }, o = {}) {
      const body = { tag_name: tag, name: title, body: '', draft: false, prerelease: prerelease === true };
      if (target) body.target_commitish = target;
      const r = await gh(['api', '-X', 'POST', `repos/${repo}/releases`, '--input', '-'], { ...o, input: JSON.stringify(body) });
      if (!r.ok) throw fail(r, 'release の作成');
    },

    async uploadAsset(repo, tag, file, o = {}) {
      const r = await gh(['release', 'upload', tag, file, `--repo=${repo}`], { ...o, timeout: 1_800_000 });
      if (!r.ok) throw fail(r, 'asset の配置');
    },

    /** 配布先にある asset の sha256。API の digest が無ければ、取り直して計算する。 */
    async assetSha256(repo, tag, asset, o = {}) {
      const m = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? '');
      if (m) return m[1];
      return this.fetchSha256(repo, tag, asset.name, o);
    },

    /** 公開物を取り直して sha256 を計算する（API の digest には頼らない）。 */
    async fetchSha256(repo, tag, name, o = {}) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsv-asset-'));
      try {
        const r = await gh(['release', 'download', tag, `--repo=${repo}`, `--pattern=${name}`, `--dir=${dir}`], { ...o, timeout: 1_800_000 });
        if (!r.ok) throw fail(r, 'asset の取り直し');
        const h = crypto.createHash('sha256');
        await new Promise((resolve, reject) => fs.createReadStream(path.join(dir, name)).on('data', (d) => h.update(d)).on('error', reject).on('end', resolve));
        return h.digest('hex');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },

    /** branch に置いた配布物を取り直して sha256 を計算する。無ければ null。 */
    async fetchFileSha256(repo, branch, file, o = {}) {
      const r = await ghBytes(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${file}?ref=${encodeURIComponent(branch)}`], o);
      if (!r.ok) {
        if (notFound(r)) return null;
        throw fail(r, '配布物の取り直し');
      }
      return crypto.createHash('sha256').update(r.stdout).digest('hex');
    },

    /** 配布物を branch に新しい file として置く（既にある file の置き換えはしない: sha を付けない）。 */
    async putBinaryFile(repo, branch, file, localFile, { message }, o = {}) {
      const body = { message, branch, content: fs.readFileSync(localFile).toString('base64') };
      const r = await gh(['api', '-X', 'PUT', `repos/${repo}/contents/${file}`, '--input', '-'], { ...o, timeout: 1_800_000, input: JSON.stringify(body) });
      if (!r.ok) throw fail(r, '配布物の配置');
    },

    async getFile(repo, branch, file, o = {}) {
      const r = await gh(['api', `repos/${repo}/contents/${file}?ref=${encodeURIComponent(branch)}`], o);
      if (!r.ok) {
        if (notFound(r)) return null;
        throw fail(r, 'Cask の読み取り');
      }
      const j = JSON.parse(r.stdout);
      return { sha: j.sha, content: Buffer.from(j.content ?? '', 'base64').toString('utf8') };
    },

    async putFile(repo, branch, file, content, { sha, message }, o = {}) {
      const body = { message, branch, content: Buffer.from(content, 'utf8').toString('base64') };
      if (sha) body.sha = sha;
      const r = await gh(['api', '-X', 'PUT', `repos/${repo}/contents/${file}`, '--input', '-'], { ...o, input: JSON.stringify(body) });
      if (!r.ok) throw fail(r, 'Cask の書き込み');
    },
  };
}
