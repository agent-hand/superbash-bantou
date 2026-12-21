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

  return {
    close: () => db.close(),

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
