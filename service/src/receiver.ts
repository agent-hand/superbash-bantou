// Git なしの入力の受け渡し口。発行した 1 回だけ PUT で受け、大きさと SHA-256 を計算し直す。
// 合えば読み取り専用で保管して確定、違えば捨てる。入力を読み出す口は無い。
// 署名済み成果物は、ジョブごとに発行した token で 1 回だけ GET できる（/d/<token>。場所は台帳の名前から決め、要求の path は使わない）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { stamp } from './redact.ts';
import { hashToken } from './store.ts';

const TOKEN_RE = /^\/u\/([A-Za-z0-9_-]{43})$/;
const DL_RE = /^\/d\/([A-Za-z0-9_-]{43})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 期限切れの受付を閉じ、保管の期限を過ぎて使われていない入力を消す。 */
export function sweepUploads({ config, store, now = () => new Date() }) {
  const t = stamp(now());
  for (const u of store.uploadsIn('pending')) {
    if (t >= u.expires_at) {
      store.setUploadState(u.id, 'expired');
      store.audit(u.principal, 'upload-expired', u.id);
    }
  }
  for (const d of store.downloadsIn('pending')) {
    if (t >= d.expires_at && store.expireDownload(d.id)) store.audit(d.principal, 'download-expired', d.id);
  }
  const limit = stamp(new Date(now().getTime() - config.retentionDays * DAY_MS));
  for (const u of store.uploadsIn('finalized')) {
    if (u.finalized_at >= limit || store.liveJobsOfUpload(u.id) > 0) continue;
    fs.rmSync(path.dirname(u.path), { recursive: true, force: true });
    store.setUploadState(u.id, 'deleted');
    store.audit(u.principal, 'upload-deleted', u.id);
  }
}

/** 開いた fd の中身の SHA-256（fd は閉じない）。 */
function sha256Fd(file, fd) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file, { fd, start: 0, autoClose: false }).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

// 無通信のまま開いている接続を切るまでの時間。止まった送受信が worker を生かし続けないようにする。
const SOCKET_IDLE_MS = 120_000;

export async function startReceiver({ config, store, now = () => new Date(), socketIdleMs = SOCKET_IDLE_MS, onActivity = () => {} }) {
  const incoming = path.join(config.dataDir, 'incoming');
  const kept = path.join(config.dataDir, 'uploads');
  fs.rmSync(incoming, { recursive: true, force: true });
  fs.mkdirSync(incoming, { recursive: true, mode: 0o700 });
  fs.mkdirSync(kept, { recursive: true, mode: 0o700 });
  // 前の起動で受信の途中だった物は、確定していないので捨てる。
  for (const u of store.uploadsIn('receiving')) {
    store.setUploadState(u.id, 'rejected');
    store.audit(u.principal, 'upload-rejected', u.id, { reason: 'interrupted' });
  }

  /** 読み出した物を応答へ書き、接続へ書き終えた byte 数（flushed）と、応答の終了まで書き終えたか（ended）を返す（投げない）。応答が閉じた・読み出しが失敗した時は、そこまでの数。読み出しの stream は閉じる。 */
  function sendAll(rs, res) {
    return new Promise((resolve) => {
      let flushed = 0;
      let ended = false;
      let done = false;
      const resume = () => rs.resume();
      const finish = () => {
        if (done) return;
        done = true;
        res.removeListener('close', finish);
        res.removeListener('drain', resume);
        rs.destroy();
        resolve({ flushed, ended });
      };
      // 照合の間に相手が切れていた時は close がもう来ないので、待たずに終える。
      if (res.destroyed) return finish();
      res.once('close', finish);
      rs.on('error', finish);
      rs.on('data', (chunk) => {
        const more = res.write(chunk, (e) => {
          if (e) finish();
          else flushed += chunk.length;
        });
        if (!more && !done) {
          rs.pause();
          res.once('drain', resume);
        }
      });
      rs.on('end', () =>
        res.end((e) => {
          if (!e) ended = true;
          finish();
        }),
      );
    });
  }

  /** 署名済み成果物の取得。未使用・期限内の token で 1 回だけ。succeeded のジョブの、台帳にある名前の物だけを返す。 */
  async function serveDownload(req, res, token, send) {
    if (req.method !== 'GET') return send(405);
    const dl = store.downloadByTokenHash(hashToken(token));
    if (!dl) return send(404);
    if (dl.state !== 'pending') return send(409);
    if (stamp(now()) >= dl.expires_at) {
      if (store.expireDownload(dl.id)) store.audit(dl.principal, 'download-expired', dl.id);
      return send(410);
    }
    const job = store.getJob(dl.job_id);
    const art = job && job.state === 'succeeded' ? (job.artifacts ?? []).find((a) => a.name === dl.name) : null;
    if (!art) return send(404);
    const file = path.join(config.dataDir, 'work', job.id, 'out', path.basename(art.name));
    // symlink を追わずに開き、開いた物（fd）だけを検査して送る。大きさと SHA-256 が台帳と合う時だけ返す。
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch {
      return send(404);
    }
    let handed = false;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size !== art.bytes) return send(404);
      if ((await sha256Fd(file, fd)) !== art.sha256) {
        store.audit(dl.principal, 'download-mismatch', dl.id, { job_id: job.id, name: art.name });
        return send(404);
      }
      if (!store.claimDownload(dl.id, stamp(now()))) return send(409);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'X-Content-Sha256': art.sha256, Connection: 'close' });
      handed = true;
      // 受け渡しの成否は、全量を接続へ書き終えたかどうかで決める。全量を受け取った client が、こちらの応答の終了より先に
      // 接続を閉じる事がある（Content-Length と Connection: close）。その時も渡し終えているので served。
      // 0 byte の物は書き終えた数では区別できないので、応答の終了まで届いた時だけ served。
      const sent = await sendAll(fs.createReadStream(file, { fd, start: 0 }), res);
      if (st.size === 0 ? sent.ended : sent.flushed === st.size) {
        store.audit(dl.principal, 'download-served', dl.id, { job_id: job.id, name: art.name, bytes: st.size });
      } else {
        // 途中で切れた物は使用済みのまま。取り直すには token を発行し直す。
        store.audit(dl.principal, 'download-aborted', dl.id, { job_id: job.id, name: art.name });
        res.destroy();
      }
    } finally {
      if (!handed) fs.closeSync(fd);
    }
  }

  async function handler(req, res) {
    const send = (status) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: status === 201 }) + '\n');
    };
    const d = DL_RE.exec(req.url || '');
    if (d) return serveDownload(req, res, d[1], send);
    const m = TOKEN_RE.exec(req.url || '');
    if (!m) return send(404);
    if (req.method !== 'PUT') return send(405);
    const up = store.uploadByTokenHash(hashToken(m[1]));
    if (!up) return send(404);
    if (up.state !== 'pending') return send(409);
    if (stamp(now()) >= up.expires_at) {
      store.setUploadState(up.id, 'expired');
      store.audit(up.principal, 'upload-expired', up.id);
      return send(410);
    }
    if (!store.claimUpload(up.id)) return send(409);

    const part = path.join(incoming, `${up.id}.part`);
    const reject = (status, reason) => {
      fs.rmSync(part, { force: true });
      store.setUploadState(up.id, 'rejected');
      store.audit(up.principal, 'upload-rejected', up.id, { reason });
      res.on('finish', () => req.destroy());
      send(status);
    };
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) !== up.bytes) return reject(Number(declared) > up.bytes ? 413 : 400, 'size');

    const hash = crypto.createHash('sha256');
    let count = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        count += chunk.length;
        if (count > up.bytes) return cb(Object.assign(new Error('too large'), { tooLarge: true }));
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(req, meter, fs.createWriteStream(part, { flags: 'wx', mode: 0o600 }));
    } catch (e) {
      return reject(e && e.tooLarge ? 413 : 400, e && e.tooLarge ? 'size' : 'aborted');
    }
    if (count !== up.bytes) return reject(400, 'size');
    if (hash.digest('hex') !== up.sha256) return reject(422, 'sha256');
    const dir = path.join(kept, up.id);
    fs.mkdirSync(dir, { mode: 0o700 });
    const dest = path.join(dir, 'input');
    fs.renameSync(part, dest);
    fs.chmodSync(dest, 0o400);
    store.finalizeUpload(up.id, dest);
    store.audit(up.principal, 'upload-finalized', up.id, { bytes: count });
    send(201);
  }

  // 受信・送信の途中の要求の数。処理が終わり、かつ応答が閉じた時に 1 つ減らす。
  let inflight = 0;
  let closed = false;
  const listener = (req, res) => {
    inflight++;
    onActivity(); // 要求の開始と終了を外へ知らせる（idle の猶予を測り直すため）
    let waiting = 2;
    const release = () => {
      if (--waiting === 0) {
        inflight--;
        onActivity();
      }
    };
    res.once('close', release);
    handler(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { Connection: 'close' });
        res.end();
      }
    }).finally(release);
  };
  const tls = config.upload.tls;
  const server = tls ? https.createServer({ cert: fs.readFileSync(tls.certFile), key: fs.readFileSync(tls.keyFile) }, listener) : http.createServer(listener);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.upload.port, config.upload.host, resolve);
  });
  // 'timeout' を聞く物が無いので、無通信の接続は node が閉じる（受信の途中なら rejected、送信の途中なら aborted になる）。
  server.setTimeout(socketIdleMs);
  const timer = setInterval(() => {
    try {
      sweepUploads({ config, store, now });
    } catch {
      // 次の回でやり直す
    }
  }, 60 * 60 * 1000);
  timer.unref();
  sweepUploads({ config, store, now });

  return {
    port: server.address().port,
    /**
     * worker の生存の理由（docs/on-demand-signing.md 3 章）。
     * inflight: 受信・送信の途中の HTTP の要求の数。
     * leaseUntil: pending で期限前の upload・download のうち、最も遅い expires_at。無ければ null。
     * 期限を過ぎた物は sweep を待たずに数えない。token・URL は載せない。
     */
    activity() {
      // 閉じた後は生存の理由にならない（台帳が先に閉じていても投げない）。
      if (closed) return { inflight: 0, leaseUntil: null };
      const t = stamp(now());
      let leaseUntil = null;
      for (const r of [...store.uploadsIn('pending'), ...store.downloadsIn('pending')]) {
        if (r.expires_at > t && (leaseUntil === null || r.expires_at > leaseUntil)) leaseUntil = r.expires_at;
      }
      return { inflight, leaseUntil };
    },
    close() {
      closed = true;
      clearInterval(timer);
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
