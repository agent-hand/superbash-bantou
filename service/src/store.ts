// ローカルの永続のジョブ台帳（SQLite）。受付（uploads）・ジョブ（jobs）・監査（audit）を持つ。
// 鍵・資格・受け渡しの token の生の値は入れない（token は hash だけ）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { stamp } from './redact.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY, principal TEXT NOT NULL, project TEXT NOT NULL, version TEXT NOT NULL, kind TEXT NOT NULL,
  bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
  path TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, finalized_at TEXT
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, principal TEXT NOT NULL, project TEXT NOT NULL, version TEXT NOT NULL, mode TEXT NOT NULL,
  input_key TEXT NOT NULL, upload_id TEXT, commit_id TEXT, kind TEXT, input_sha256 TEXT, input_bytes INTEGER,
  state TEXT NOT NULL, stage TEXT, resume_stage TEXT, error_code TEXT, error TEXT, blocker TEXT,
  signing TEXT, artifacts TEXT NOT NULL DEFAULT '[]', distribution TEXT,
  queued_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (project, version, mode, input_key)
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, principal TEXT, op TEXT NOT NULL, subject TEXT, detail TEXT
);
CREATE TABLE IF NOT EXISTS downloads (
  id TEXT PRIMARY KEY, principal TEXT NOT NULL, job_id TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
);
`;

const JSON_COLS = ['blocker', 'signing', 'artifacts', 'distribution'];
const JOB_COLS = ['state', 'stage', 'resume_stage', 'error_code', 'error', ...JSON_COLS];
export const RUNNING = Object.freeze(['validating', 'building', 'signing', 'verifying', 'publishing', 'published']);

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function newId(prefix) {
  let s = '';
  for (const b of crypto.randomBytes(12)) s += ALPHABET[b % 32];
  return `${prefix}_${s}`;
}
export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * 同じ台帳で動く worker を 1 つにする lock。別の SQLite file を排他で開いたままにする（process が落ちれば OS が外す）。
 * 取れない時は code: 'worker-running' の誤り。
 */
export function acquireWorkerLock(file) {
  const db = new DatabaseSync(file);
  try {
    fs.chmodSync(file, 0o600);
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
  } catch (e) {
    try {
      db.close();
    } catch {
      // 元の誤りを返す
    }
    if (e && (e.errcode === 5 || /locked|busy/i.test(String(e.message)))) throw Object.assign(new Error('ほかの worker が同じ台帳で動いている'), { code: 'worker-running' });
    throw e;
  }
  return {
    release() {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 既に外れている
      }
      try {
        db.close();
      } catch {
        // 既に閉じている
      }
    },
  };
}

export function openStore(file, { now = () => new Date() } = {}) {
  const db = new DatabaseSync(file);
  fs.chmodSync(file, 0o600);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(SCHEMA);
  const iso = () => stamp(now());
  const plain = (r) => (r ? { ...r } : null);
  const job = (r) => {
    if (!r) return null;
    const j = { ...r };
    for (const k of JSON_COLS) j[k] = j[k] == null ? null : JSON.parse(j[k]);
    return j;
  };
  const marks = RUNNING.map(() => '?').join(', ');

  // この起動で送り始めた取得（used にした物）。送り終わり・途中切れの監査が付くまでは送信中として数える。
  const serving = new Set();
  const auditMark = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM audit').get().n);

  return {
    close: () => db.close(),

    /** 待ち・実行中のジョブの数（読むだけ）。 */
    jobsPending: () => Number(db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued' OR state IN (${marks})`).get(...RUNNING).n),

    /**
     * 止めてよいかの材料（at は判定の時刻）。
     * jobs: 待ち・実行中のジョブ。receiving: 受信中の受付。serving: 送信中の取得。
     * leases: 未消費で期限内の受け渡し（受付・取得）。leaseUntil: その中で最も遅い期限。期限を過ぎた物は数えない（掃除を待たない）。
     */
    activity(at) {
      for (const id of serving) {
        if (db.prepare("SELECT 1 FROM audit WHERE id > ? AND subject = ? AND op IN ('download-served', 'download-aborted') LIMIT 1").get(auditMark, id)) serving.delete(id);
      }
      const n = (sql, ...args) => Number(db.prepare(sql).get(...args).n);
      const up = db.prepare("SELECT COUNT(*) AS n, MAX(expires_at) AS until FROM uploads WHERE state = 'pending' AND expires_at > ?").get(at);
      const dl = db.prepare("SELECT COUNT(*) AS n, MAX(expires_at) AS until FROM downloads WHERE state = 'pending' AND expires_at > ?").get(at);
      const untils = [up.until, dl.until].filter((v) => typeof v === 'string').sort();
      return {
        jobs: n(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued' OR state IN (${marks})`, ...RUNNING),
        receiving: n("SELECT COUNT(*) AS n FROM uploads WHERE state = 'receiving'"),
        serving: serving.size,
        leases: Number(up.n) + Number(dl.n),
        leaseUntil: untils.length ? untils[untils.length - 1] : null,
      };
    },

    audit(principal, op, subject, detail) {
      db.prepare('INSERT INTO audit (at, principal, op, subject, detail) VALUES (?, ?, ?, ?, ?)').run(iso(), principal ?? null, op, subject ?? null, detail == null ? null : JSON.stringify(detail));
    },
    auditRows: () => db.prepare('SELECT at, principal, op, subject, detail FROM audit ORDER BY id').all().map(plain),

    createUpload(u) {
      db.prepare('INSERT INTO uploads (id, principal, project, version, kind, bytes, sha256, token_hash, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(u.id, u.principal, u.project, u.version, u.kind, u.bytes, u.sha256, u.token_hash, 'pending', iso(), u.expires_at);
    },
    getUpload: (id) => plain(db.prepare('SELECT * FROM uploads WHERE id = ?').get(id)),
    uploadByTokenHash: (h) => plain(db.prepare('SELECT * FROM uploads WHERE token_hash = ?').get(h)),
    /** 1 回だけの書き込み: pending の物だけを receiving にする。取れたら true。 */
    claimUpload: (id) => db.prepare("UPDATE uploads SET state = 'receiving' WHERE id = ? AND state = 'pending'").run(id).changes === 1,
    setUploadState(id, state) {
      db.prepare('UPDATE uploads SET state = ? WHERE id = ?').run(state, id);
    },
    finalizeUpload(id, filePath) {
      db.prepare("UPDATE uploads SET state = 'finalized', path = ?, finalized_at = ? WHERE id = ? AND state = 'receiving'").run(filePath, iso(), id);
    },
    uploadsIn: (state) => db.prepare('SELECT * FROM uploads WHERE state = ?').all(state).map(plain),
    /** その受付を入力にした、まだ終わっていないジョブの数。 */
    liveJobsOfUpload: (id) => Number(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE upload_id = ? AND state NOT IN ('succeeded', 'failed')").get(id).n),

    /** 取得の token を作る。同じジョブ・同じ名前の未使用の物は、先に無効にする（再発行で古い token は使えない）。 */
    createDownload(d) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("UPDATE downloads SET state = 'revoked' WHERE job_id = ? AND name = ? AND state = 'pending'").run(d.job_id, d.name);
        db.prepare('INSERT INTO downloads (id, principal, job_id, name, token_hash, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(d.id, d.principal, d.job_id, d.name, d.token_hash, 'pending', iso(), d.expires_at);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    downloadByTokenHash: (h) => plain(db.prepare('SELECT * FROM downloads WHERE token_hash = ?').get(h)),
    /** 1 回だけの読み出し: pending の物だけを used にする。取れたら true。 */
    /** at は判定の時刻。期限を過ぎた物は取れない。 */
    claimDownload(id, at) {
      const ok = db.prepare("UPDATE downloads SET state = 'used', used_at = ? WHERE id = ? AND state = 'pending' AND expires_at > ?").run(iso(), id, at).changes === 1;
      if (ok) serving.add(id);
      return ok;
    },
    /** pending の物だけを expired にする（使用済み・無効の物は書き換えない）。変えたら true。 */
    expireDownload: (id) => db.prepare("UPDATE downloads SET state = 'expired' WHERE id = ? AND state = 'pending'").run(id).changes === 1,
    setDownloadState(id, state) {
      db.prepare('UPDATE downloads SET state = ? WHERE id = ?').run(state, id);
    },
    downloadsIn: (state) => db.prepare('SELECT * FROM downloads WHERE state = ?').all(state).map(plain),

    insertJob(j) {
      const t = iso();
      db.prepare('INSERT INTO jobs (id, principal, project, version, mode, input_key, upload_id, commit_id, kind, input_sha256, input_bytes, state, queued_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(j.id, j.principal, j.project, j.version, j.mode, j.input_key, j.upload_id ?? null, j.commit_id ?? null, j.kind ?? null, j.input_sha256 ?? null, j.input_bytes ?? null, 'queued', t, t);
    },
    getJob: (id) => job(db.prepare('SELECT * FROM jobs WHERE id = ?').get(id)),
    findJob: (project, version, mode, inputKey) => job(db.prepare('SELECT * FROM jobs WHERE project = ? AND version = ? AND mode = ? AND input_key = ?').get(project, version, mode, inputKey)),
    jobsOfVersion: (project, version) => db.prepare('SELECT * FROM jobs WHERE project = ? AND version = ? ORDER BY rowid').all(project, version).map(job),
    nextQueued: () => job(db.prepare("SELECT * FROM jobs WHERE state = 'queued' ORDER BY updated_at, rowid LIMIT 1").get()),
    /** 走っている途中で止まった物（サービスの停止・異常終了）。 */
    unfinishedJobs: () => db.prepare(`SELECT * FROM jobs WHERE state IN (${marks}) OR (state = 'failed' AND error_code = 'interrupted') ORDER BY rowid`).all(...RUNNING).map(job),
    updateJob(id, patch) {
      const keys = Object.keys(patch).filter((k) => JOB_COLS.includes(k));
      const values = keys.map((k) => (JSON_COLS.includes(k) ? (patch[k] == null ? null : JSON.stringify(patch[k])) : (patch[k] ?? null)));
      const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
      db.prepare(`UPDATE jobs SET ${sets} WHERE id = ?`).run(...values, iso(), id);
    },
  };
}
