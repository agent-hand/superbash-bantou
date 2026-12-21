#!/usr/bin/env node

// service/src/app.ts
import fs6 from "node:fs";
import path3 from "node:path";

// service/src/core.ts
import crypto2 from "node:crypto";

// service/src/config.ts
import fs from "node:fs";
import path from "node:path";
var KINDS = Object.freeze(["app-archive", "cli-archive", "source-archive"]);
var PERMS = Object.freeze(["upload", "verify", "publish"]);
var METHODS = Object.freeze(["adhoc", "self-signed", "developer-id"]);
var ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
var PRINCIPAL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
var ConfigError = class extends Error {
};
function bad(message) {
  throw new ConfigError(`\u7BA1\u7406\u8A2D\u5B9A\u304C\u4E0D\u6B63: ${message}`);
}
var isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function absPath(v, name) {
  if (typeof v !== "string" || !path.isAbsolute(v)) bad(`${name} \u306F\u7D76\u5BFE path`);
  return v;
}
function posInt(v, name) {
  if (!Number.isSafeInteger(v) || v <= 0) bad(`${name} \u306F\u6B63\u306E\u6574\u6570`);
  return v;
}
function normalizeProject(id, p) {
  if (!ID_RE.test(id)) bad(`\u88FD\u54C1\u306E ID ${JSON.stringify(id)}`);
  if (!isObj(p)) bad(`projects.${id}`);
  if (!Array.isArray(p.kinds) || p.kinds.length === 0 || p.kinds.some((k) => !KINDS.includes(k))) bad(`projects.${id}.kinds`);
  if (!isObj(p.signing) || !METHODS.includes(p.signing.method)) bad(`projects.${id}.signing.method \u306F ${METHODS.join("\u30FB")} \u306E\u3069\u308C\u304B`);
  const grants = {};
  for (const [who, perms] of Object.entries(isObj(p.grants) ? p.grants : {})) {
    if (!PRINCIPAL_RE.test(who)) bad(`projects.${id}.grants \u306E\u4E3B\u4F53 ${JSON.stringify(who)}`);
    if (!Array.isArray(perms) || perms.some((x) => !PERMS.includes(x))) bad(`projects.${id}.grants.${who}`);
    grants[who] = [...new Set(perms)];
  }
  const d = isObj(p.distribution) ? p.distribution : {};
  const visibility = d.visibility ?? "private";
  if (visibility !== "public" && visibility !== "private") bad(`projects.${id}.distribution.visibility`);
  const returnUrls = d.returnUrls === true;
  if (returnUrls && visibility !== "public") bad(`projects.${id}.distribution: \u975E\u516C\u958B\u306E\u88FD\u54C1\u306F URL \u3092\u8FD4\u305B\u306A\u3044`);
  return {
    kinds: [...p.kinds],
    maxBytes: posInt(p.maxBytes, `projects.${id}.maxBytes`),
    arch: Array.isArray(p.arch) ? [...p.arch] : null,
    signing: { ...p.signing },
    grants,
    distribution: { ...d, channel: typeof d.channel === "string" ? d.channel : "verification", visibility, returnUrls }
  };
}
function normalizeConfig(raw) {
  if (!isObj(raw)) bad("object \u3067\u306A\u3044");
  const dataDir = absPath(raw.dataDir, "dataDir");
  if (!Array.isArray(raw.sockets) || raw.sockets.length === 0) bad("sockets \u304C\u7121\u3044");
  const sockets = raw.sockets.map((s, i) => {
    if (!isObj(s)) bad(`sockets[${i}]`);
    const principal = s.principal ?? null;
    if (principal !== null && (typeof principal !== "string" || !PRINCIPAL_RE.test(principal))) bad(`sockets[${i}].principal`);
    const mode = s.mode === void 0 ? 384 : Number.parseInt(String(s.mode), 8);
    if (!(mode >= 0 && mode <= 511)) bad(`sockets[${i}].mode`);
    return { path: absPath(s.path, `sockets[${i}].path`), principal, mode };
  });
  if (new Set(sockets.map((s) => s.path)).size !== sockets.length) bad("sockets \u306E path \u304C\u91CD\u306A\u3063\u3066\u3044\u308B");
  const u = isObj(raw.upload) ? raw.upload : {};
  const listen = isObj(u.listen) ? u.listen : {};
  const upload = {
    host: typeof listen.host === "string" ? listen.host : "127.0.0.1",
    port: Number.isSafeInteger(listen.port) && listen.port >= 0 ? listen.port : 0,
    publicBase: typeof u.publicBase === "string" ? u.publicBase.replace(/\/+$/, "") : null,
    tls: isObj(u.tls) ? { certFile: absPath(u.tls.certFile, "upload.tls.certFile"), keyFile: absPath(u.tls.keyFile, "upload.tls.keyFile") } : null,
    ttlSeconds: posInt(u.ttlSeconds ?? 1800, "upload.ttlSeconds")
  };
  const projects = {};
  for (const [id, p] of Object.entries(isObj(raw.projects) ? raw.projects : {})) projects[id] = normalizeProject(id, p);
  return { dataDir, sockets, upload, retentionDays: posInt(raw.retentionDays ?? 30, "retentionDays"), projects };
}
function loadConfig(file) {
  absPath(file, "\u7BA1\u7406\u8A2D\u5B9A\u306E\u5834\u6240");
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    bad("file \u304C\u7121\u3044");
  }
  if (st.mode & 18) bad("\u307B\u304B\u306E user \u304C\u66F8\u3051\u308B file");
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    bad("JSON \u3067\u306A\u3044");
  }
  return normalizeConfig(raw);
}
function hasHttpsUpload(config) {
  try {
    return new URL(config.upload.publicBase).protocol === "https:";
  } catch {
    return false;
  }
}

// service/src/redact.ts
var URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi;
var PATH_RE = /(?:\/Users|\/home|\/private|\/var|\/tmp|\/opt|\/Library|\/Volumes)\/[^\s'"`)]*/g;
var KEYCHAIN_RE = /[^\s'"`()]*\.keychain(?:-db)?/g;
function redactLine(text) {
  const first = String(text ?? "").split("\n").map((s) => s.trim()).find((s) => s !== "");
  return (first || "\u7406\u7531\u306E\u8A18\u9332\u304C\u7121\u3044").replace(URL_RE, "<url>").replace(KEYCHAIN_RE, "<keychain>").replace(PATH_RE, "<path>").slice(0, 300);
}
function stamp(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

// service/src/store.ts
import crypto from "node:crypto";
import fs2 from "node:fs";
import { DatabaseSync } from "node:sqlite";
var SCHEMA = `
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
var JSON_COLS = ["blocker", "signing", "artifacts", "distribution"];
var JOB_COLS = ["state", "stage", "resume_stage", "error_code", "error", ...JSON_COLS];
var RUNNING = Object.freeze(["validating", "building", "signing", "verifying", "publishing", "published"]);
var ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function newId(prefix) {
  let s = "";
  for (const b of crypto.randomBytes(12)) s += ALPHABET[b % 32];
  return `${prefix}_${s}`;
}
function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}
function openStore(file, { now = () => /* @__PURE__ */ new Date() } = {}) {
  const db = new DatabaseSync(file);
  fs2.chmodSync(file, 384);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  db.exec(SCHEMA);
  const iso = () => stamp(now());
  const plain = (r) => r ? { ...r } : null;
  const job = (r) => {
    if (!r) return null;
    const j = { ...r };
    for (const k of JSON_COLS) j[k] = j[k] == null ? null : JSON.parse(j[k]);
    return j;
  };
  const marks = RUNNING.map(() => "?").join(", ");
  return {
    close: () => db.close(),
    audit(principal, op, subject, detail) {
      db.prepare("INSERT INTO audit (at, principal, op, subject, detail) VALUES (?, ?, ?, ?, ?)").run(iso(), principal ?? null, op, subject ?? null, detail == null ? null : JSON.stringify(detail));
    },
    auditRows: () => db.prepare("SELECT at, principal, op, subject, detail FROM audit ORDER BY id").all().map(plain),
    createUpload(u) {
      db.prepare("INSERT INTO uploads (id, principal, project, version, kind, bytes, sha256, token_hash, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(u.id, u.principal, u.project, u.version, u.kind, u.bytes, u.sha256, u.token_hash, "pending", iso(), u.expires_at);
    },
    getUpload: (id) => plain(db.prepare("SELECT * FROM uploads WHERE id = ?").get(id)),
    uploadByTokenHash: (h) => plain(db.prepare("SELECT * FROM uploads WHERE token_hash = ?").get(h)),
    /** 1 回だけの書き込み: pending の物だけを receiving にする。取れたら true。 */
    claimUpload: (id) => db.prepare("UPDATE uploads SET state = 'receiving' WHERE id = ? AND state = 'pending'").run(id).changes === 1,
    setUploadState(id, state) {
      db.prepare("UPDATE uploads SET state = ? WHERE id = ?").run(state, id);
    },
    finalizeUpload(id, filePath) {
      db.prepare("UPDATE uploads SET state = 'finalized', path = ?, finalized_at = ? WHERE id = ? AND state = 'receiving'").run(filePath, iso(), id);
    },
    uploadsIn: (state) => db.prepare("SELECT * FROM uploads WHERE state = ?").all(state).map(plain),
    /** その受付を入力にした、まだ終わっていないジョブの数。 */
    liveJobsOfUpload: (id) => Number(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE upload_id = ? AND state NOT IN ('succeeded', 'failed')").get(id).n),
    insertJob(j) {
      const t = iso();
      db.prepare("INSERT INTO jobs (id, principal, project, version, mode, input_key, upload_id, commit_id, kind, input_sha256, input_bytes, state, queued_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(j.id, j.principal, j.project, j.version, j.mode, j.input_key, j.upload_id ?? null, j.commit_id ?? null, j.kind ?? null, j.input_sha256 ?? null, j.input_bytes ?? null, "queued", t, t);
    },
    getJob: (id) => job(db.prepare("SELECT * FROM jobs WHERE id = ?").get(id)),
    findJob: (project, version, mode, inputKey) => job(db.prepare("SELECT * FROM jobs WHERE project = ? AND version = ? AND mode = ? AND input_key = ?").get(project, version, mode, inputKey)),
    jobsOfVersion: (project, version) => db.prepare("SELECT * FROM jobs WHERE project = ? AND version = ? ORDER BY rowid").all(project, version).map(job),
    nextQueued: () => job(db.prepare("SELECT * FROM jobs WHERE state = 'queued' ORDER BY updated_at, rowid LIMIT 1").get()),
    /** 走っている途中で止まった物（サービスの停止・異常終了）。 */
    unfinishedJobs: () => db.prepare(`SELECT * FROM jobs WHERE state IN (${marks}) OR (state = 'failed' AND error_code = 'interrupted') ORDER BY rowid`).all(...RUNNING).map(job),
    updateJob(id, patch) {
      const keys = Object.keys(patch).filter((k) => JOB_COLS.includes(k));
      const values = keys.map((k) => JSON_COLS.includes(k) ? patch[k] == null ? null : JSON.stringify(patch[k]) : patch[k] ?? null);
      const sets = [...keys.map((k) => `${k} = ?`), "updated_at = ?"].join(", ");
      db.prepare(`UPDATE jobs SET ${sets} WHERE id = ?`).run(...values, iso(), id);
    }
  };
}

// service/src/core.ts
var RE = {
  project: /^[a-z0-9][a-z0-9-]{0,63}$/,
  version: /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/,
  sha256: /^[0-9a-f]{64}$/,
  commit: /^[0-9a-f]{40}$/,
  upload: /^upl_[0-9A-Za-z]{6,40}$/,
  job: /^job_[0-9A-Za-z]{6,40}$/
};
var MODES = ["verify", "publish"];
var no = (error_code, error) => ({ ok: false, error_code, error });
var isObj2 = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var str = (v, re) => typeof v === "string" && re.test(v);
var INVALID = () => no("invalid-request", "\u8981\u6C42\u306E\u5F62\u304C\u4E0D\u6B63");
function createCore({ config, store, now = () => /* @__PURE__ */ new Date(), wake = () => {
} }) {
  const projectOf = (id) => Object.hasOwn(config.projects, id) ? config.projects[id] : null;
  const can = (principal, p, perm) => Object.hasOwn(p.grants, principal) && p.grants[principal].includes(perm);
  function prepareUpload(principal, a) {
    if (!str(a.project, RE.project) || !str(a.version, RE.version) || !KINDS.includes(a.kind) || !Number.isSafeInteger(a.bytes) || a.bytes <= 0 || !str(a.sha256, RE.sha256)) return INVALID();
    const p = projectOf(a.project);
    if (!p) return no("project-unknown", "\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044\u88FD\u54C1");
    if (!can(principal, p, "upload")) return no("forbidden", "\u3053\u306E\u88FD\u54C1\u3078\u9001\u308B\u6A29\u9650\u304C\u7121\u3044");
    if (!p.kinds.includes(a.kind)) return no("kind-not-allowed", "\u3053\u306E\u88FD\u54C1\u306B\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044\u7A2E\u985E");
    if (!hasHttpsUpload(config)) return no("upload-endpoint-unavailable", "HTTPS \u306E\u53D7\u3051\u6E21\u3057\u5148\u304C\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044");
    if (a.bytes > p.maxBytes) return no("upload-too-large", "\u88FD\u54C1\u306E\u4E0A\u9650\u3092\u8D85\u3048\u308B");
    const token = crypto2.randomBytes(32).toString("base64url");
    const id = newId("upl");
    const expires_at = stamp(new Date(now().getTime() + config.upload.ttlSeconds * 1e3));
    store.createUpload({ id, principal, project: a.project, version: a.version, kind: a.kind, bytes: a.bytes, sha256: a.sha256, token_hash: hashToken(token), expires_at });
    store.audit(principal, "prepare-upload", id, { project: a.project, version: a.version, kind: a.kind, bytes: a.bytes, sha256: a.sha256 });
    return { ok: true, upload_id: id, expires_at, upload: { method: "PUT", url: `${config.upload.publicBase}/u/${token}`, headers: { "Content-Type": "application/octet-stream" } } };
  }
  function resolveUpload(principal, a) {
    const u = store.getUpload(a.upload_id);
    if (!u || u.principal !== principal || ["rejected", "expired", "deleted"].includes(u.state)) return { error: no("upload-not-found", "\u7121\u3044\u30FB\u671F\u9650\u5207\u308C\u30FB\u307B\u304B\u306E\u4E3B\u4F53\u306E upload_id") };
    if (u.state !== "finalized") {
      if (stamp(now()) >= u.expires_at) return { error: no("upload-not-found", "\u7121\u3044\u30FB\u671F\u9650\u5207\u308C\u30FB\u307B\u304B\u306E\u4E3B\u4F53\u306E upload_id") };
      return { error: no("upload-incomplete", "\u307E\u3060\u78BA\u5B9A\u3057\u3066\u3044\u306A\u3044") };
    }
    if (u.project !== a.project || u.version !== a.version) return { error: no("upload-mismatch", "\u88FD\u54C1\u30FB\u7248\u304C\u53D7\u4ED8\u3068\u9055\u3046") };
    return { input: { input_key: `sha256:${u.sha256}`, upload_id: u.id, kind: u.kind, input_sha256: u.sha256, input_bytes: u.bytes } };
  }
  function submit(principal, a) {
    const hasUpload = a.upload_id !== void 0;
    const hasCommit = a.commit !== void 0;
    if (!str(a.project, RE.project) || !str(a.version, RE.version) || !MODES.includes(a.mode) || hasUpload === hasCommit) return INVALID();
    if (hasUpload ? !str(a.upload_id, RE.upload) : !str(a.commit, RE.commit)) return INVALID();
    const p = projectOf(a.project);
    if (!p) return no("project-unknown", "\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044\u88FD\u54C1");
    if (!can(principal, p, a.mode)) return no("forbidden", `\u3053\u306E\u88FD\u54C1\u306E ${a.mode} \u306E\u6A29\u9650\u304C\u7121\u3044`);
    if (hasCommit) return no("commit-not-allowed", "\u767B\u9332\u6E08\u307F\u306E repo\u30FB\u8A31\u3057\u305F ref \u306B\u7121\u3044 commit");
    const r = resolveUpload(principal, a);
    if (r.error) return r.error;
    const { input } = r;
    if (!p.kinds.includes(input.kind)) return no("kind-not-allowed", "\u3053\u306E\u88FD\u54C1\u306B\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044\u7A2E\u985E");
    const existing = store.findJob(a.project, a.version, a.mode, input.input_key);
    if (existing) {
      if (existing.principal !== principal) return no("forbidden", "\u540C\u3058\u5165\u529B\u306E\u30B8\u30E7\u30D6\u3092\u5225\u306E\u4E3B\u4F53\u304C\u6301\u3063\u3066\u3044\u308B");
      let state = existing.state;
      if (state === "failed" && existing.blocker && existing.blocker.resumable) {
        store.updateJob(existing.id, { state: "queued", resume_stage: existing.blocker.stage, error_code: null, error: null, blocker: null });
        store.audit(principal, "resume", existing.id, { from: existing.blocker.stage });
        state = "queued";
        wake();
      }
      return { ok: true, job_id: existing.id, state, deduplicated: true };
    }
    const conflict = store.jobsOfVersion(a.project, a.version).some((j) => j.input_key !== input.input_key && (j.state !== "failed" || ["publishing", "published"].includes(j.stage)));
    if (conflict) return no("version-input-conflict", "\u540C\u3058\u7248\u3067\u5165\u529B\u306E hash \u304C\u9055\u3046");
    if (a.mode === "publish") {
      const verified = store.findJob(a.project, a.version, "verify", input.input_key);
      if (!verified || verified.state !== "succeeded") return no("verify-required", "\u540C\u3058 hash \u306E verify \u306E\u5408\u683C\u304C\u7121\u3044");
    }
    const id = newId("job");
    store.insertJob({ id, principal, project: a.project, version: a.version, mode: a.mode, ...input });
    store.audit(principal, "submit", id, { project: a.project, version: a.version, mode: a.mode, input_key: input.input_key });
    wake();
    return { ok: true, job_id: id, state: "queued", deduplicated: false };
  }
  function status(principal, a) {
    if (!str(a.job_id, RE.job)) return INVALID();
    const j = store.getJob(a.job_id);
    if (!j || j.principal !== principal) return no("job-not-found", "\u7121\u3044\u3001\u307E\u305F\u306F\u307B\u304B\u306E\u4E3B\u4F53\u306E\u30B8\u30E7\u30D6");
    const p = projectOf(j.project);
    const out = { ok: true, job_id: j.id, project: j.project, version: j.version, mode: j.mode, state: j.state };
    if (j.stage) out.stage = j.stage;
    if (j.state === "failed") {
      out.error_code = j.error_code;
      out.error = j.error;
      if (j.blocker) out.blocker = j.blocker;
    }
    out.input = j.commit_id ? { kind: j.kind, commit: j.commit_id } : { kind: j.kind, sha256: j.input_sha256, bytes: j.input_bytes };
    if (j.signing) out.signing = j.signing;
    out.artifacts = j.artifacts ?? [];
    if (j.distribution) {
      const d = j.distribution;
      const allow = p ? p.distribution.returnUrls : false;
      out.distribution = { channel: d.channel ?? p?.distribution.channel, visibility: d.visibility ?? p?.distribution.visibility ?? "private", reconciled: d.reconciled ?? {}, urls: allow && Array.isArray(d.urls) ? d.urls : [] };
      if (!allow && d.ref) out.distribution.ref = d.ref;
    }
    out.timestamps = { queued_at: j.queued_at, updated_at: j.updated_at };
    return out;
  }
  const OPS = { "prepare-upload": prepareUpload, submit, status };
  function handle(principal, req) {
    try {
      if (!isObj2(req) || req.v !== 1 || typeof req.op !== "string" || !Object.hasOwn(OPS, req.op) || !isObj2(req.args)) return INVALID();
      if (principal === null || principal === void 0) return no("principal-unknown", "\u5165\u53E3\u306E\u4E3B\u4F53\u304C\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044");
      return OPS[req.op](principal, req.args);
    } catch {
      return no("service-unavailable", "\u30B5\u30FC\u30D3\u30B9\u306E\u5185\u90E8\u306E\u8AA4\u308A");
    }
  }
  return { handle };
}

// service/src/receiver.ts
import crypto3 from "node:crypto";
import fs3 from "node:fs";
import http from "node:http";
import https from "node:https";
import path2 from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
var TOKEN_RE = /^\/u\/([A-Za-z0-9_-]{43})$/;
var DAY_MS = 24 * 60 * 60 * 1e3;
function sweepUploads({ config, store, now = () => /* @__PURE__ */ new Date() }) {
  const t = stamp(now());
  for (const u of store.uploadsIn("pending")) {
    if (t >= u.expires_at) {
      store.setUploadState(u.id, "expired");
      store.audit(u.principal, "upload-expired", u.id);
    }
  }
  const limit = stamp(new Date(now().getTime() - config.retentionDays * DAY_MS));
  for (const u of store.uploadsIn("finalized")) {
    if (u.finalized_at >= limit || store.liveJobsOfUpload(u.id) > 0) continue;
    fs3.rmSync(path2.dirname(u.path), { recursive: true, force: true });
    store.setUploadState(u.id, "deleted");
    store.audit(u.principal, "upload-deleted", u.id);
  }
}
async function startReceiver({ config, store, now = () => /* @__PURE__ */ new Date() }) {
  const incoming = path2.join(config.dataDir, "incoming");
  const kept = path2.join(config.dataDir, "uploads");
  fs3.rmSync(incoming, { recursive: true, force: true });
  fs3.mkdirSync(incoming, { recursive: true, mode: 448 });
  fs3.mkdirSync(kept, { recursive: true, mode: 448 });
  for (const u of store.uploadsIn("receiving")) {
    store.setUploadState(u.id, "rejected");
    store.audit(u.principal, "upload-rejected", u.id, { reason: "interrupted" });
  }
  async function handler(req, res) {
    const send = (status) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ ok: status === 201 }) + "\n");
    };
    const m = TOKEN_RE.exec(req.url || "");
    if (!m) return send(404);
    if (req.method !== "PUT") return send(405);
    const up = store.uploadByTokenHash(hashToken(m[1]));
    if (!up) return send(404);
    if (up.state !== "pending") return send(409);
    if (stamp(now()) >= up.expires_at) {
      store.setUploadState(up.id, "expired");
      store.audit(up.principal, "upload-expired", up.id);
      return send(410);
    }
    if (!store.claimUpload(up.id)) return send(409);
    const part = path2.join(incoming, `${up.id}.part`);
    const reject = (status, reason) => {
      fs3.rmSync(part, { force: true });
      store.setUploadState(up.id, "rejected");
      store.audit(up.principal, "upload-rejected", up.id, { reason });
      res.on("finish", () => req.destroy());
      send(status);
    };
    const declared = req.headers["content-length"];
    if (declared !== void 0 && Number(declared) !== up.bytes) return reject(Number(declared) > up.bytes ? 413 : 400, "size");
    const hash = crypto3.createHash("sha256");
    let count = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        count += chunk.length;
        if (count > up.bytes) return cb(Object.assign(new Error("too large"), { tooLarge: true }));
        hash.update(chunk);
        cb(null, chunk);
      }
    });
    try {
      await pipeline(req, meter, fs3.createWriteStream(part, { flags: "wx", mode: 384 }));
    } catch (e) {
      return reject(e && e.tooLarge ? 413 : 400, e && e.tooLarge ? "size" : "aborted");
    }
    if (count !== up.bytes) return reject(400, "size");
    if (hash.digest("hex") !== up.sha256) return reject(422, "sha256");
    const dir = path2.join(kept, up.id);
    fs3.mkdirSync(dir, { mode: 448 });
    const dest = path2.join(dir, "input");
    fs3.renameSync(part, dest);
    fs3.chmodSync(dest, 256);
    store.finalizeUpload(up.id, dest);
    store.audit(up.principal, "upload-finalized", up.id, { bytes: count });
    send(201);
  }
  const listener = (req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { Connection: "close" });
        res.end();
      }
    });
  };
  const tls = config.upload.tls;
  const server = tls ? https.createServer({ cert: fs3.readFileSync(tls.certFile), key: fs3.readFileSync(tls.keyFile) }, listener) : http.createServer(listener);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.upload.port, config.upload.host, resolve);
  });
  const timer = setInterval(() => {
    try {
      sweepUploads({ config, store, now });
    } catch {
    }
  }, 60 * 60 * 1e3);
  timer.unref();
  sweepUploads({ config, store, now });
  return {
    port: server.address().port,
    close() {
      clearInterval(timer);
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

// service/src/runner.ts
import crypto4 from "node:crypto";
import fs4 from "node:fs";
var STAGES = Object.freeze({
  verify: ["validating", "building", "signing", "verifying"],
  publish: ["validating", "building", "signing", "verifying", "publishing", "published"]
});
var MISSING = { building: "build-failed", signing: "signing-key-unavailable", verifying: "signature-mismatch", publishing: "publish-credential-unavailable", published: "cask-update-failed" };
var GENERIC = { validating: "archive-invalid", building: "build-failed", signing: "signing-failed", verifying: "signature-mismatch", publishing: "publish-failed", published: "cask-update-failed" };
var StageError = class extends Error {
  constructor(code, message, { step = null, resumable = true } = {}) {
    super(message);
    this.code = code;
    this.step = step;
    this.resumable = resumable;
  }
};
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto4.createHash("sha256");
    fs4.createReadStream(file).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });
}
async function checkBinding(ctx) {
  const { input } = ctx;
  if (!input.path) throw new StageError("archive-invalid", "\u78BA\u5B9A\u3057\u305F\u5165\u529B\u304C\u7121\u3044", { resumable: false });
  let size;
  try {
    size = fs4.statSync(input.path).size;
  } catch {
    throw new StageError("archive-invalid", "\u4FDD\u7BA1\u3057\u305F\u5165\u529B\u304C\u7121\u3044", { resumable: false });
  }
  if (size !== input.bytes || await sha256File(input.path) !== input.sha256) throw new StageError("archive-invalid", "\u4FDD\u7BA1\u3057\u305F\u5165\u529B\u304C\u53D7\u4ED8\u3068\u9055\u3046", { resumable: false });
}
function createRunner({ config, store, executors = {} }) {
  let loop = null;
  let stopped = false;
  let current = null;
  function save(id, patch) {
    if (stopped || !patch) return;
    const j = store.getJob(id);
    const out = {};
    if (patch.signing) out.signing = { ...j.signing ?? {}, ...patch.signing };
    if (Array.isArray(patch.artifacts)) out.artifacts = patch.artifacts;
    if (patch.distribution) out.distribution = { ...j.distribution ?? {}, ...patch.distribution, reconciled: { ...j.distribution?.reconciled ?? {}, ...patch.distribution.reconciled ?? {} } };
    if (Object.keys(out).length) store.updateJob(id, out);
  }
  async function runJob(queued) {
    const order = STAGES[queued.mode];
    const project = config.projects[queued.project];
    const upload = queued.upload_id ? store.getUpload(queued.upload_id) : null;
    const input = { kind: queued.kind, sha256: queued.input_sha256, bytes: queued.input_bytes, path: upload && upload.state === "finalized" ? upload.path : null, commit: queued.commit_id };
    for (let i = Math.max(0, order.indexOf(queued.resume_stage ?? "")); i < order.length; i++) {
      const stage = order[i];
      const abort = new AbortController();
      current = { id: queued.id, stage, abort };
      store.updateJob(queued.id, { state: stage, stage, resume_stage: null, error_code: null, error: null, blocker: null });
      try {
        if (!project) throw new StageError("project-unknown", "\u88FD\u54C1\u306E\u767B\u9332\u304C\u7121\u304F\u306A\u3063\u305F", { resumable: true });
        const ctx = {
          job: store.getJob(queued.id),
          projectId: queued.project,
          project,
          input,
          signal: abort.signal,
          evidence: queued.mode === "publish" ? store.findJob(queued.project, queued.version, "verify", queued.input_key) : null,
          save: (patch) => save(queued.id, patch)
        };
        if (stage === "validating") await checkBinding(ctx);
        const exec = executors[stage];
        if (exec) save(queued.id, await exec(ctx));
        else if (stage === "building" && queued.kind !== "source-archive") {
        } else if (stage !== "validating") throw new StageError(MISSING[stage], "\u3053\u306E\u5DE5\u7A0B\u306E\u5B9F\u884C\u7CFB\u304C\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044");
      } catch (e) {
        if (stopped) return;
        const known = e instanceof StageError;
        store.updateJob(queued.id, { state: "failed", stage, error_code: known ? e.code : GENERIC[stage], error: redactLine(e && e.message), blocker: { stage, step: known ? e.step : null, resumable: known ? e.resumable : true } });
        store.audit(queued.principal, "job-failed", queued.id, { stage, error_code: known ? e.code : GENERIC[stage] });
        current = null;
        return;
      }
      if (stopped) return;
    }
    store.updateJob(queued.id, { state: "succeeded", error_code: null, error: null, blocker: null });
    store.audit(queued.principal, "job-succeeded", queued.id, { mode: queued.mode });
    current = null;
  }
  return {
    /** 前の起動で途中だった物を、止まった工程から続ける形で待ちへ戻す。 */
    recover() {
      for (const j of store.unfinishedJobs()) {
        store.updateJob(j.id, { state: "queued", resume_stage: j.stage, error_code: null, error: null, blocker: null });
        store.audit(j.principal, "job-recovered", j.id, { from: j.stage });
      }
    },
    wake() {
      if (stopped || loop) return;
      loop = (async () => {
        await null;
        try {
          for (; ; ) {
            if (stopped) break;
            const j = store.nextQueued();
            if (!j) break;
            await runJob(j);
          }
        } catch (e) {
          process.stderr.write(`release-service: runner: ${redactLine(e && e.message)}
`);
        } finally {
          loop = null;
        }
      })();
    },
    /** 待ちが空になるまで待つ（test 用）。 */
    async idle() {
      while (loop) await loop;
    },
    /** 止める。走っている工程は中断として残し、次の起動で続ける。 */
    stop() {
      if (stopped) return;
      if (current) {
        store.updateJob(current.id, { state: "failed", stage: current.stage, error_code: "interrupted", error: "\u30B5\u30FC\u30D3\u30B9\u306E\u505C\u6B62\u3067\u4E2D\u65AD", blocker: { stage: current.stage, step: null, resumable: true } });
        current.abort.abort();
      }
      stopped = true;
    }
  };
}

// service/src/server.ts
import fs5 from "node:fs";
import net from "node:net";
var MAX_REQUEST = 64 * 1024;
var TIMEOUT_MS = 1e4;
function serve(conn, principal, handle) {
  const chunks = [];
  let size = 0;
  let done = false;
  const reply = (value) => {
    if (done) return;
    done = true;
    conn.end(JSON.stringify(value) + "\n");
  };
  const invalid = () => reply({ ok: false, error_code: "invalid-request", error: "\u8981\u6C42\u306E\u5F62\u304C\u4E0D\u6B63" });
  conn.setTimeout(TIMEOUT_MS, () => conn.destroy());
  conn.on("error", () => {
  });
  conn.on("data", (c) => {
    if (done) return;
    size += c.length;
    if (size > MAX_REQUEST) return invalid();
    chunks.push(c);
    const all = Buffer.concat(chunks);
    const nl = all.indexOf(10);
    if (nl < 0) return;
    let req;
    try {
      req = JSON.parse(all.subarray(0, nl).toString("utf8"));
    } catch {
      return invalid();
    }
    reply(handle(principal, req));
  });
}
async function listenSockets(sockets, handle) {
  const servers = [];
  for (const s of sockets) {
    try {
      if (!fs5.lstatSync(s.path).isSocket()) throw new Error("socket \u306E\u5834\u6240\u306B\u5225\u306E\u7269\u304C\u3042\u308B");
      fs5.unlinkSync(s.path);
    } catch (e) {
      if (!e || e.code !== "ENOENT") throw e;
    }
    const server = net.createServer((c) => serve(c, s.principal, handle));
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(s.path, resolve);
    });
    fs5.chmodSync(s.path, s.mode);
    servers.push(server);
  }
  return { close: () => Promise.all(servers.map((sv) => new Promise((r) => sv.close(() => r())))) };
}

// service/src/app.ts
async function start(config, { executors = {}, now = () => /* @__PURE__ */ new Date() } = {}) {
  fs6.mkdirSync(config.dataDir, { recursive: true, mode: 448 });
  const store = openStore(path3.join(config.dataDir, "ledger.sqlite"), { now });
  const runner = createRunner({ config, store, executors });
  const core = createCore({ config, store, now, wake: () => runner.wake() });
  const receiver = await startReceiver({ config, store, now });
  const sockets = await listenSockets(config.sockets, (principal, req) => core.handle(principal, req));
  runner.recover();
  runner.wake();
  return {
    core,
    runner,
    store,
    uploadPort: receiver.port,
    async close() {
      await sockets.close();
      await receiver.close();
      runner.stop();
      store.close();
    }
  };
}

// service/src/main.ts
process.umask(63);
try {
  const config = loadConfig(process.env.RELEASE_SERVICE_CONFIG ?? "");
  const svc = await start(config);
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    svc.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.stderr.write("release-service: \u8D77\u52D5\u3057\u305F\n");
} catch (e) {
  process.stderr.write(`release-service: ${redactLine(e && e.message)}
`);
  process.exit(4);
}
