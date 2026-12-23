#!/usr/bin/env node
var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// service/src/main.ts
import path8 from "node:path";

// service/src/gh-backend.ts
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var BackendError = class extends Error {
  constructor(message, credential = false) {
    super(message);
    this.credential = credential;
  }
};
function isExec(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
var firstLine = (s) => String(s || "").split("\n").map((x) => x.trim()).find((x) => x !== "") || "";
function createGhBackend({ env = process.env } = {}) {
  const bin = [env.RELEASE_SERVICE_GH, "/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"].find((p) => typeof p === "string" && path.isAbsolute(p) && isExec(p)) ?? null;
  const childEnv = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: env.HOME ?? "", GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" };
  function gh(args, { signal, timeout = 12e4, input, cwd } = {}) {
    if (!bin) return Promise.reject(new BackendError("gh \u304C\u7121\u3044", true));
    return new Promise((resolve) => {
      const child = execFile(bin, args, { env: childEnv, cwd, signal, timeout, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => resolve({ ok: !error, stdout: stdout || "", stderr: stderr || "" }));
      if (child.stdin) child.stdin.end(input ?? "");
    });
  }
  function ghBytes(args, { signal, timeout = 18e5 } = {}) {
    if (!bin) return Promise.reject(new BackendError("gh \u304C\u7121\u3044", true));
    return new Promise((resolve) => {
      const child = execFile(bin, args, { env: childEnv, signal, timeout, maxBuffer: 512 * 1024 * 1024, encoding: "buffer" }, (error, stdout, stderr) => resolve({ ok: !error, stdout: stdout ?? Buffer.alloc(0), stderr: String(stderr ?? "") }));
      if (child.stdin) child.stdin.end();
    });
  }
  const notFound = (r) => /HTTP 404/.test(r.stderr);
  function fail(r, what) {
    const credential = /HTTP 40[13]|gh auth login|authentication|credentials/i.test(r.stderr);
    return new BackendError(`${what}\u304C\u5931\u6557: ${firstLine(r.stderr) || "gh \u304C\u7570\u5E38\u7D42\u4E86"}`, credential);
  }
  return {
    async getRelease(repo, tag, o = {}) {
      const r = await gh(["api", `repos/${repo}/releases/tags/${tag}`], o);
      if (!r.ok) {
        if (notFound(r)) return null;
        throw fail(r, "release \u306E\u8AAD\u307F\u53D6\u308A");
      }
      const j = JSON.parse(r.stdout);
      return { draft: j.draft === true, prerelease: j.prerelease === true, assets: (j.assets ?? []).filter((a) => a.state === void 0 || a.state === "uploaded").map((a) => ({ name: a.name, size: a.size, digest: a.digest ?? null, url: a.browser_download_url ?? null })) };
    },
    async createRelease(repo, tag, { prerelease, target, title }, o = {}) {
      const body = { tag_name: tag, name: title, body: "", draft: false, prerelease: prerelease === true };
      if (target) body.target_commitish = target;
      const r = await gh(["api", "-X", "POST", `repos/${repo}/releases`, "--input", "-"], { ...o, input: JSON.stringify(body) });
      if (!r.ok) throw fail(r, "release \u306E\u4F5C\u6210");
    },
    async uploadAsset(repo, tag, file, o = {}) {
      const r = await gh(["release", "upload", tag, file, `--repo=${repo}`], { ...o, timeout: 18e5 });
      if (!r.ok) throw fail(r, "asset \u306E\u914D\u7F6E");
    },
    /** 配布先にある asset の sha256。API の digest が無ければ、取り直して計算する。 */
    async assetSha256(repo, tag, asset, o = {}) {
      const m = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? "");
      if (m) return m[1];
      return this.fetchSha256(repo, tag, asset.name, o);
    },
    /** 公開物を取り直して sha256 を計算する（API の digest には頼らない）。 */
    async fetchSha256(repo, tag, name, o = {}) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsv-asset-"));
      try {
        const r = await gh(["release", "download", tag, `--repo=${repo}`, `--pattern=${name}`, `--dir=${dir}`], { ...o, timeout: 18e5 });
        if (!r.ok) throw fail(r, "asset \u306E\u53D6\u308A\u76F4\u3057");
        const h = crypto.createHash("sha256");
        await new Promise((resolve, reject) => fs.createReadStream(path.join(dir, name)).on("data", (d) => h.update(d)).on("error", reject).on("end", resolve));
        return h.digest("hex");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    /** branch に置いた配布物を取り直して sha256 を計算する。無ければ null。 */
    async fetchFileSha256(repo, branch, file, o = {}) {
      const r = await ghBytes(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${file}?ref=${encodeURIComponent(branch)}`], o);
      if (!r.ok) {
        if (notFound(r)) return null;
        throw fail(r, "\u914D\u5E03\u7269\u306E\u53D6\u308A\u76F4\u3057");
      }
      return crypto.createHash("sha256").update(r.stdout).digest("hex");
    },
    /** 配布物を branch に新しい file として置く（既にある file の置き換えはしない: sha を付けない）。 */
    async putBinaryFile(repo, branch, file, localFile, { message }, o = {}) {
      const body = { message, branch, content: fs.readFileSync(localFile).toString("base64") };
      const r = await gh(["api", "-X", "PUT", `repos/${repo}/contents/${file}`, "--input", "-"], { ...o, timeout: 18e5, input: JSON.stringify(body) });
      if (!r.ok) throw fail(r, "\u914D\u5E03\u7269\u306E\u914D\u7F6E");
    },
    async getFile(repo, branch, file, o = {}) {
      const r = await gh(["api", `repos/${repo}/contents/${file}?ref=${encodeURIComponent(branch)}`], o);
      if (!r.ok) {
        if (notFound(r)) return null;
        throw fail(r, "Cask \u306E\u8AAD\u307F\u53D6\u308A");
      }
      const j = JSON.parse(r.stdout);
      return { sha: j.sha, content: Buffer.from(j.content ?? "", "base64").toString("utf8") };
    },
    async putFile(repo, branch, file, content, { sha, message }, o = {}) {
      const body = { message, branch, content: Buffer.from(content, "utf8").toString("base64") };
      if (sha) body.sha = sha;
      const r = await gh(["api", "-X", "PUT", `repos/${repo}/contents/${file}`, "--input", "-"], { ...o, input: JSON.stringify(body) });
      if (!r.ok) throw fail(r, "Cask \u306E\u66F8\u304D\u8FBC\u307F");
    }
  };
}

// service/src/publishers.ts
import crypto3 from "node:crypto";
import fs4 from "node:fs";

// service/src/runner.ts
import crypto2 from "node:crypto";
import fs3 from "node:fs";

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

// service/src/config.ts
import fs2 from "node:fs";
import net from "node:net";
import path2 from "node:path";
var KINDS = Object.freeze(["app-archive", "cli-archive", "source-archive"]);
var PERMS = Object.freeze(["upload", "verify", "publish"]);
var METHODS = Object.freeze(["adhoc", "self-signed", "developer-id"]);
var FORMATS = Object.freeze(["zip", "dmg", "tar.gz"]);
var OUTPUT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
var VOLUME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,26}$/;
var APP_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\.app$/;
var TARGET_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
var URL_RE2 = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~\/+-]*$/;
var SHA1_RE = /^[0-9A-Fa-f]{40}$/;
var SHA256_RE = /^[0-9A-Fa-f]{64}$/;
var ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
var PRINCIPAL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
var ConfigError = class extends Error {
};
function bad(message) {
  throw new ConfigError(`\u7BA1\u7406\u8A2D\u5B9A\u304C\u4E0D\u6B63: ${message}`);
}
var isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function absPath(v, name) {
  if (typeof v !== "string" || !path2.isAbsolute(v)) bad(`${name} \u306F\u7D76\u5BFE path`);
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
  if (p.signing.runtime !== void 0 && typeof p.signing.runtime !== "boolean") bad(`projects.${id}.signing.runtime \u306F\u771F\u507D\u5024`);
  const signing = { ...p.signing };
  for (const [key, re] of [["certSha1", SHA1_RE], ["certSha256", SHA256_RE]]) {
    if (signing[key] === void 0) continue;
    if (typeof signing[key] !== "string" || !re.test(signing[key])) bad(`projects.${id}.signing.${key} \u306F hex \u306E\u6307\u7D0B`);
    signing[key] = key === "certSha1" ? signing[key].toUpperCase() : signing[key].toLowerCase();
  }
  const grants = {};
  for (const [who, perms] of Object.entries(isObj(p.grants) ? p.grants : {})) {
    if (!PRINCIPAL_RE.test(who)) bad(`projects.${id}.grants \u306E\u4E3B\u4F53 ${JSON.stringify(who)}`);
    if (!Array.isArray(perms) || perms.some((x) => !PERMS.includes(x))) bad(`projects.${id}.grants.${who}`);
    grants[who] = [...new Set(perms)];
  }
  const o = isObj(p.output) ? p.output : {};
  const format = o.format ?? "zip";
  if (!FORMATS.includes(format)) bad(`projects.${id}.output.format \u306F ${FORMATS.join("\u30FB")} \u306E\u3069\u308C\u304B`);
  if (format === "dmg" && p.kinds.some((k) => k !== "app-archive")) bad(`projects.${id}.output.format: dmg \u306F app-archive \u3060\u3051`);
  if (format === "tar.gz" && p.kinds.some((k) => k !== "cli-archive")) bad(`projects.${id}.output.format: tar.gz \u306F cli-archive \u3060\u3051`);
  if (o.name !== void 0 && (typeof o.name !== "string" || !OUTPUT_NAME_RE.test(o.name.replaceAll("{version}", "0")) || o.name.includes("..") || !o.name.endsWith(`.${format}`))) bad(`projects.${id}.output.name`);
  if (o.volumeName !== void 0 && (typeof o.volumeName !== "string" || !VOLUME_RE.test(o.volumeName))) bad(`projects.${id}.output.volumeName`);
  let apps = null;
  if (o.apps !== void 0) {
    if (format !== "dmg" || !Array.isArray(o.apps) || o.apps.length < 2 || o.apps.length > 8 || o.apps.some((a) => typeof a !== "string" || !APP_RE.test(a)) || new Set(o.apps.map((a) => a.toLowerCase())).size !== o.apps.length) bad(`projects.${id}.output.apps`);
    apps = [...o.apps];
  }
  let updater = null;
  if (o.updater !== void 0) {
    const u = o.updater;
    const at = `projects.${id}.output.updater`;
    if (format !== "dmg" || !isObj(u)) bad(at);
    if (typeof u.archive !== "string" || !OUTPUT_NAME_RE.test(u.archive) || u.archive.includes("..") || !u.archive.endsWith(".app.tar.gz")) bad(`${at}.archive`);
    if (typeof u.manifest !== "string" || !OUTPUT_NAME_RE.test(u.manifest) || u.manifest.includes("..") || !u.manifest.endsWith(".json")) bad(`${at}.manifest`);
    if (typeof u.target !== "string" || !TARGET_RE.test(u.target)) bad(`${at}.target`);
    if (typeof u.url !== "string" || !URL_RE2.test(u.url.replaceAll("{version}", "0"))) bad(`${at}.url`);
    if (!new URL(u.url.replaceAll("{version}", "0")).pathname.endsWith(`/${u.archive}`)) bad(`${at}.url \u306F archive \u306E\u540D\u524D\u3067\u7D42\u308F\u308B`);
    if (typeof u.publicKey !== "string" || !/^[A-Za-z0-9+/=]{40,400}$/.test(u.publicKey)) bad(`${at}.publicKey`);
    if (u.notes !== void 0 && (typeof u.notes !== "string" || u.notes.length > 2e3)) bad(`${at}.notes`);
    updater = { archive: u.archive, manifest: u.manifest, target: u.target, url: u.url, publicKey: u.publicKey, notes: u.notes ?? "", keyFile: absPath(u.keyFile, `${at}.keyFile`), passwordFile: u.passwordFile === void 0 ? null : absPath(u.passwordFile, `${at}.passwordFile`) };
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
    signing,
    output: { format, name: o.name ?? null, volumeName: o.volumeName ?? null, ...apps ? { apps } : {}, ...updater ? { updater } : {} },
    grants,
    distribution: { ...d, channel: typeof d.channel === "string" ? d.channel : "verification", visibility, returnUrls }
  };
}
function normalizePolicy(who, p) {
  if (!PRINCIPAL_RE.test(who)) bad(`policies \u306E\u4E3B\u4F53 ${JSON.stringify(who)}`);
  if (!isObj(p)) bad(`policies.${who}`);
  for (const k of ["grants", "distribution"]) if (p[k] !== void 0) bad(`policies.${who}.${k} \u306F\u66F8\u3051\u306A\u3044\uFF08\u672A\u767B\u9332\u306E\u88FD\u54C1\u306F upload\u30FBverify \u3060\u3051\u3067\u3001\u914D\u5E03\u3057\u306A\u3044\uFF09`);
  if (isObj(p.output) && p.output.updater !== void 0) bad(`policies.${who}.output.updater \u306F\u66F8\u3051\u306A\u3044`);
  const n = normalizeProject("policy", { kinds: p.kinds, maxBytes: p.maxBytes, arch: p.arch, signing: p.signing, output: p.output });
  return { ...n, grants: { [who]: ["upload", "verify"] }, unregistered: true };
}
function resolveProject(config, id, principal) {
  if (Object.hasOwn(config.projects, id)) return config.projects[id];
  if (typeof principal !== "string" || !isObj(config.policies) || !Object.hasOwn(config.policies, principal)) return null;
  return config.policies[principal];
}
function normalizeSigning(s) {
  if (s === void 0 || s === null) return null;
  if (!isObj(s)) bad("signing");
  return {
    keychain: absPath(s.keychain, "signing.keychain"),
    secretFile: absPath(s.secretFile, "signing.secretFile"),
    helper: absPath(s.helper, "signing.helper"),
    home: absPath(s.home, "signing.home")
  };
}
function normalizeReadAs(r) {
  if (r === void 0 || r === null) return {};
  if (!isObj(r)) bad("readAs");
  const out = {};
  for (const [who, list] of Object.entries(r)) {
    if (!PRINCIPAL_RE.test(who)) bad(`readAs \u306E\u4E3B\u4F53 ${JSON.stringify(who)}`);
    if (!Array.isArray(list) || list.length === 0 || list.some((x) => typeof x !== "string" || !PRINCIPAL_RE.test(x) || x === who)) bad(`readAs.${who}`);
    if (new Set(list).size !== list.length) bad(`readAs.${who} \u304C\u91CD\u306A\u3063\u3066\u3044\u308B`);
    out[who] = [...list];
  }
  return out;
}
function normalizeActivation(a) {
  if (a === void 0 || a === null) return null;
  if (!isObj(a)) bad("activation");
  for (const k of Object.keys(a)) if (k !== "mode" && k !== "idleGraceSeconds") bad(`activation.${k} \u306F\u66F8\u3051\u306A\u3044`);
  if (a.mode !== "launchd") bad("activation.mode \u306F launchd");
  const idleGraceSeconds = posInt(a.idleGraceSeconds, "activation.idleGraceSeconds");
  if (idleGraceSeconds > 86400) bad("activation.idleGraceSeconds \u306F 86400 \u4EE5\u4E0B");
  return { mode: "launchd", idleGraceSeconds };
}
function listenHost(v) {
  if (typeof v !== "string") return "127.0.0.1";
  const why = "upload.listen.host \u306F\u4F4F\u6240 1 \u3064\uFF08\u5168 interface\u30FB\u7A7A\u6587\u5B57\u30FB\u6570\u5B57\u3060\u3051\u306E\u7701\u7565\u5F62\u30FB\u82F1\u6570\u5B57\u3068 . : % - _ \u4EE5\u5916\u306E\u5B57\u306F\u66F8\u3051\u306A\u3044\uFF09";
  if (v === "" || v !== v.trim()) bad(why);
  if (!/^[A-Za-z0-9._:%-]+$/.test(v)) bad(why);
  const kind = net.isIP(v);
  if (kind !== 6 && /[:%]/.test(v)) bad(why);
  if (kind === 4 && v === "0.0.0.0") bad(why);
  if (kind === 6) {
    let h = "";
    try {
      h = new URL(`http://[${v.split("%")[0]}]`).hostname;
    } catch {
      bad(why);
    }
    if (h === "[::]" || h === "[::ffff:0:0]") bad(why);
  }
  if (kind === 0 && (/^[0-9.]+$/.test(v) || /^0x/i.test(v))) bad(why);
  return v;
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
  const activation = normalizeActivation(raw.activation);
  if (activation && sockets.some((s) => s.principal === null)) bad("activation \u306E\u6642\u306F sockets[].principal \u304C\u8981\u308B");
  const u = isObj(raw.upload) ? raw.upload : {};
  const listen = isObj(u.listen) ? u.listen : {};
  const upload = {
    host: listenHost(listen.host),
    port: Number.isSafeInteger(listen.port) && listen.port >= 0 ? listen.port : 0,
    publicBase: typeof u.publicBase === "string" ? u.publicBase.replace(/\/+$/, "") : null,
    tls: isObj(u.tls) ? { certFile: absPath(u.tls.certFile, "upload.tls.certFile"), keyFile: absPath(u.tls.keyFile, "upload.tls.keyFile") } : null,
    ttlSeconds: posInt(u.ttlSeconds ?? 1800, "upload.ttlSeconds")
  };
  const projects = {};
  for (const [id, p] of Object.entries(isObj(raw.projects) ? raw.projects : {})) projects[id] = normalizeProject(id, p);
  return { dataDir, sockets, upload, retentionDays: posInt(raw.retentionDays ?? 30, "retentionDays"), signing: normalizeSigning(raw.signing), readAs: normalizeReadAs(raw.readAs), activation, projects, policies: Object.fromEntries(Object.entries(isObj(raw.policies) ? raw.policies : {}).map(([who, p]) => [who, normalizePolicy(who, p)])) };
}
function loadConfig(file) {
  absPath(file, "\u7BA1\u7406\u8A2D\u5B9A\u306E\u5834\u6240");
  let st;
  try {
    st = fs2.statSync(file);
  } catch {
    bad("file \u304C\u7121\u3044");
  }
  if (st.mode & 18) bad("\u307B\u304B\u306E user \u304C\u66F8\u3051\u308B file");
  let raw;
  try {
    raw = JSON.parse(fs2.readFileSync(file, "utf8"));
  } catch {
    bad("JSON \u3067\u306A\u3044");
  }
  const config = normalizeConfig(raw);
  if (config.signing) checkHelper(config.signing.helper);
  return config;
}
function checkHelper(helper) {
  if (!path2.isAbsolute(helper) || helper.endsWith("/") || path2.normalize(helper) !== helper) bad("signing.helper \u306F\u6B63\u898F\u306E\u7D76\u5BFE path");
  const targets = [[helper, false]];
  for (let d = path2.dirname(helper); ; d = path2.dirname(d)) {
    targets.push([d, true]);
    if (d === path2.dirname(d)) break;
  }
  for (const [f, dir] of targets) {
    let st;
    try {
      st = fs2.lstatSync(f);
    } catch {
      bad("signing.helper \u304C\u7121\u3044");
    }
    if (st.isSymbolicLink() || (dir ? !st.isDirectory() : !st.isFile()) || st.uid !== 0 || (st.mode & 18) !== 0) bad("signing.helper \u304C root \u306E\u6301\u3061\u7269\u3067\u306A\u3044\u304B\u3001\u307B\u304B\u306E user \u304C\u66F8\u3051\u308B");
  }
}
function hasHttpsUpload(config) {
  try {
    return new URL(config.upload.publicBase).protocol === "https:";
  } catch {
    return false;
  }
}

// service/src/runner.ts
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
    const h = crypto2.createHash("sha256");
    fs3.createReadStream(file).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });
}
async function checkBinding(ctx) {
  const { input } = ctx;
  if (!input.path) throw new StageError("archive-invalid", "\u78BA\u5B9A\u3057\u305F\u5165\u529B\u304C\u7121\u3044", { resumable: false });
  let size;
  try {
    size = fs3.statSync(input.path).size;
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
    const project = resolveProject(config, queued.project, queued.principal);
    const upload = queued.upload_id ? store.getUpload(queued.upload_id) : null;
    const input = { kind: queued.kind, sha256: queued.input_sha256, bytes: queued.input_bytes, path: upload && upload.state === "finalized" ? upload.path : null, commit: queued.commit_id };
    for (let i = Math.max(0, order.indexOf(queued.resume_stage ?? "")); i < order.length; i++) {
      const stage = order[i];
      const abort = new AbortController();
      current = { id: queued.id, stage, abort };
      store.updateJob(queued.id, { state: stage, stage, resume_stage: null, error_code: null, error: null, blocker: null });
      try {
        if (!project) throw new StageError("project-unknown", "\u88FD\u54C1\u306E\u767B\u9332\u304C\u7121\u304F\u306A\u3063\u305F", { resumable: true });
        if (project.unregistered && queued.mode === "publish") throw new StageError("forbidden", "\u672A\u767B\u9332\u306E\u88FD\u54C1\u306F\u516C\u958B\u3067\u304D\u306A\u3044", { resumable: false });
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
    /** 止めてよいかの材料。待ち・実行中のジョブがあるか、待ちを捌いている最中なら busy。 */
    activity: () => ({ busy: loop !== null || store.jobsPending() > 0 }),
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

// service/src/publishers.ts
var RE = {
  repo: /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/,
  ref: /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/,
  tag: /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/,
  file: /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/
};
var STABLE_BRANCHES = ["main", "master"];
var isObj2 = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var str = (v, re) => typeof v === "string" && re.test(v) && !v.includes("..");
function sha256File2(file) {
  return new Promise((resolve, reject) => {
    const h = crypto3.createHash("sha256");
    fs4.createReadStream(file).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });
}
function planOf(ctx, code = "publish-failed") {
  const fail = (m) => new StageError(code, `\u914D\u5E03\u306E\u767B\u9332\u5024\u304C\u4E0D\u6B63: ${m}`, { step: "config", resumable: false });
  const d = ctx.project.distribution ?? {};
  const stable = d.channel === "stable";
  const r = d.release;
  const c = d.cask;
  const f = d.files;
  if (f !== void 0 && r !== void 0) throw fail("release \u3068 files \u306F\u7247\u65B9\u3060\u3051");
  let release = null;
  let files = null;
  if (f !== void 0) {
    if (!isObj2(f) || !str(f.repo, RE.repo)) throw fail("files.repo");
    if (!str(f.branch, RE.ref)) throw fail("files.branch");
    if (!str(f.dir, RE.file)) throw fail("files.dir");
    if (!stable && STABLE_BRANCHES.includes(f.branch)) throw fail("\u691C\u8A3C\u306E\u914D\u5E03\u306F\u5B89\u5B9A\u7248\u306E branch \u3078\u66F8\u304B\u306A\u3044");
    files = { repo: f.repo, branch: f.branch, dir: f.dir };
  } else {
    if (!isObj2(r) || !str(r.repo, RE.repo)) throw fail("release.repo");
    const tag = String(r.tag ?? "v{version}").replaceAll("{version}", ctx.job.version);
    if (!str(tag, RE.tag)) throw fail("release.tag");
    if (r.target !== void 0 && !str(r.target, RE.ref)) throw fail("release.target");
    const prerelease = r.prerelease === void 0 ? !stable : r.prerelease === true;
    if (!stable && !prerelease) throw fail("\u691C\u8A3C\u306E\u914D\u5E03\u306F prerelease \u3060\u3051");
    release = { repo: r.repo, tag, prerelease, target: r.target ?? null };
  }
  if (!isObj2(c) || !str(c.repo, RE.repo)) throw fail("cask.repo");
  if (!str(c.branch, RE.ref)) throw fail("cask.branch");
  if (!str(c.path, RE.file)) throw fail("cask.path");
  if (typeof c.template !== "string" || !c.template.includes("{{sha256}}") || !c.template.includes("{{version}}")) throw fail("cask.template");
  if (!stable && STABLE_BRANCHES.includes(c.branch)) throw fail("\u691C\u8A3C\u306E\u914D\u5E03\u306F\u5B89\u5B9A\u7248\u306E branch \u3078\u66F8\u304B\u306A\u3044");
  return {
    channel: typeof d.channel === "string" ? d.channel : "verification",
    release,
    files,
    cask: { repo: c.repo, branch: c.branch, path: c.path, template: c.template }
  };
}
function renderCask(template, vars) {
  return template.replace(/\{\{(version|sha256|url)\}\}/g, (_, k) => vars[k]);
}
function createPublishers({ backend, locate }) {
  async function call(code, step, fn) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof StageError) throw e;
      throw new StageError(e && e.credential ? "publish-credential-unavailable" : code, e && e.message || "\u914D\u5E03\u5148\u306E\u64CD\u4F5C\u304C\u5931\u6557", { step, resumable: true });
    }
  }
  async function artifactOf(ctx, a) {
    if (!a) throw new StageError("publish-failed", "\u691C\u8A3C\u6E08\u307F\u306E\u6210\u679C\u7269\u304C\u7121\u3044", { step: "artifact", resumable: false });
    const file = locate(ctx, a.name);
    let size = -1;
    try {
      size = fs4.statSync(file).size;
    } catch {
    }
    if (size !== a.bytes || await sha256File2(file) !== a.sha256) throw new StageError("publish-failed", "\u691C\u8A3C\u6E08\u307F\u306E\u6210\u679C\u7269\u304C\u53F0\u5E33\u3068\u9055\u3046", { step: "artifact", resumable: false });
    return { ...a, file };
  }
  async function placeFile(ctx, plan, art) {
    const { repo, branch, dir } = plan.files;
    const file = `${dir}/${art.name}`;
    const o = { signal: ctx.signal };
    let got = await call("publish-failed", "file-read", () => backend.fetchFileSha256(repo, branch, file, o));
    if (got === null) {
      if (ctx.job.distribution?.reconciled?.assets === "match") throw new StageError("publish-failed", "\u53F0\u5E33\u3067\u306F\u914D\u7F6E\u6E08\u307F\u306E\u7269\u304C\u914D\u5E03\u5148\u306B\u7121\u3044", { step: "reconcile", resumable: false });
      await call("publish-failed", "file-put", () => backend.putBinaryFile(repo, branch, file, art.file, { message: `${ctx.projectId} ${ctx.job.version}\uFF08${plan.channel}\uFF09: ${art.name}` }, o));
      got = await call("publish-failed", "file-verify", () => backend.fetchFileSha256(repo, branch, file, o));
      if (got === null) throw new StageError("publish-failed", "\u7F6E\u3044\u305F\u7269\u304C\u914D\u5E03\u5148\u306B\u7121\u3044", { step: "file-verify", resumable: true });
      if (got !== art.sha256) throw new StageError("publish-failed", "\u7F6E\u3044\u305F\u7269\u306E hash \u304C\u6210\u679C\u7269\u3068\u9055\u3046", { step: "file-verify", resumable: false });
    } else if (got !== art.sha256) {
      throw new StageError("distribution-conflict", "\u540C\u3058\u5834\u6240\u306B\u5185\u5BB9\u306E\u9055\u3046\u7269\u304C\u65E2\u306B\u3042\u308B\uFF08\u4E0A\u66F8\u304D\u3057\u306A\u3044\uFF09", { step: "file-conflict", resumable: false });
    }
    const ref = `ref_${crypto3.createHash("sha256").update(`${repo}@${branch}/${file}`).digest("hex").slice(0, 12)}`;
    return { distribution: { channel: plan.channel, reconciled: { assets: "match" }, urls: [], ref } };
  }
  return {
    /** release を照合して無ければ作り、asset を照合して無ければ置く。置いた後に hash を読み戻す。 */
    async publishing(ctx) {
      const plan = planOf(ctx, "publish-failed");
      const list = Array.isArray(ctx.job.artifacts) ? ctx.job.artifacts : [];
      if (list.length === 0 || new Set(list.map((a) => a && a.name)).size !== list.length) throw new StageError("publish-failed", "\u691C\u8A3C\u6E08\u307F\u306E\u6210\u679C\u7269\u304C\u7121\u3044", { step: "artifact", resumable: false });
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
      let rel = await call("publish-failed", "release-read", () => backend.getRelease(repo, tag, o));
      if (!rel) {
        if (ctx.job.distribution?.reconciled?.release === "present") throw new StageError("publish-failed", "\u53F0\u5E33\u3067\u306F\u4F5C\u6210\u6E08\u307F\u306E release \u304C\u914D\u5E03\u5148\u306B\u7121\u3044", { step: "reconcile", resumable: false });
        await call("publish-failed", "release-create", () => backend.createRelease(repo, tag, { prerelease, target, title: `${ctx.projectId} ${ctx.job.version}\uFF08${plan.channel}\uFF09` }, o));
        rel = await call("publish-failed", "release-read", () => backend.getRelease(repo, tag, o));
        if (!rel) throw new StageError("publish-failed", "\u4F5C\u3063\u305F release \u304C\u8AAD\u3081\u306A\u3044", { step: "release-read", resumable: true });
      }
      if (rel.draft || rel.prerelease !== prerelease) throw new StageError("distribution-conflict", "\u65E2\u306B\u3042\u308B release \u306E\u7A2E\u5225\u304C\u767B\u9332\u3068\u9055\u3046\uFF08\u89E6\u308C\u306A\u3044\uFF09", { step: "release-conflict", resumable: false });
      ctx.save({ distribution: { reconciled: { release: "present" } } });
      const urls = [];
      for (const art2 of arts) {
        let asset = rel.assets.find((x) => x.name === art2.name);
        if (asset) {
          const got = await call("publish-failed", "asset-read", () => backend.assetSha256(repo, tag, asset, o));
          if (got !== art2.sha256) throw new StageError("distribution-conflict", "\u540C\u3058\u540D\u524D\u3067\u5185\u5BB9\u306E\u9055\u3046 asset \u304C\u65E2\u306B\u3042\u308B\uFF08\u4E0A\u66F8\u304D\u3057\u306A\u3044\uFF09", { step: "asset-conflict", resumable: false });
        } else {
          await call("publish-failed", "asset-upload", () => backend.uploadAsset(repo, tag, art2.file, o));
          rel = await call("publish-failed", "release-read", () => backend.getRelease(repo, tag, o));
          asset = rel ? rel.assets.find((x) => x.name === art2.name) : null;
          if (!asset) throw new StageError("publish-failed", "\u7F6E\u3044\u305F asset \u304C\u914D\u5E03\u5148\u306B\u7121\u3044", { step: "asset-verify", resumable: true });
          const got = await call("publish-failed", "asset-read", () => backend.assetSha256(repo, tag, asset, o));
          if (got !== art2.sha256) throw new StageError("publish-failed", "\u7F6E\u3044\u305F asset \u306E hash \u304C\u6210\u679C\u7269\u3068\u9055\u3046", { step: "asset-verify", resumable: false });
        }
        if (asset.url) urls.push(asset.url);
      }
      const ref = `ref_${crypto3.createHash("sha256").update(`${repo}@${tag}/${art.name}`).digest("hex").slice(0, 12)}`;
      return { distribution: { channel: plan.channel, reconciled: { release: "present", assets: "match" }, urls, ref } };
    },
    /** 公開物をすべて取り直して hash を照合し、全部が合ってから Cask を照合する（違う時だけ書き、書いた後に読み戻す）。 */
    async published(ctx) {
      const plan = planOf(ctx, "cask-update-failed");
      const art = Array.isArray(ctx.job.artifacts) ? ctx.job.artifacts[0] : null;
      const d = ctx.job.distribution ?? {};
      if (!art || d.reconciled?.assets !== "match") throw new StageError("cask-update-failed", "\u914D\u7F6E\u306E\u7167\u5408\u304C\u6E08\u3093\u3067\u3044\u306A\u3044", { step: "reconcile", resumable: true });
      const url = Array.isArray(d.urls) ? d.urls[0] : void 0;
      if (plan.cask.template.includes("{{url}}") && !url) throw new StageError("cask-update-failed", "\u914D\u7F6E\u3057\u305F\u7269\u306E URL \u304C\u7121\u3044", { step: "reconcile", resumable: true });
      const want = renderCask(plan.cask.template, { version: ctx.job.version, sha256: art.sha256, url });
      const { repo, branch, path: file } = plan.cask;
      const o = { signal: ctx.signal };
      for (const x of [...ctx.job.artifacts.slice(1), art]) {
        const g = await call("fetch-verify-failed", "fetch", () => plan.files ? backend.fetchFileSha256(plan.files.repo, plan.files.branch, `${plan.files.dir}/${x.name}`, o) : backend.fetchSha256(plan.release.repo, plan.release.tag, x.name, o));
        if (g !== x.sha256) throw new StageError("fetch-verify-failed", "\u516C\u958B\u7269\u3092\u53D6\u308A\u76F4\u3057\u305F hash \u304C\u6210\u679C\u7269\u3068\u9055\u3046", { step: "fetch-verify", resumable: false });
      }
      const cur = await call("cask-update-failed", "cask-read", () => backend.getFile(repo, branch, file, o));
      if (!cur || cur.content !== want) {
        await call("cask-update-failed", "cask", () => backend.putFile(repo, branch, file, want, { sha: cur ? cur.sha : null, message: `${ctx.projectId} ${ctx.job.version}\uFF08${plan.channel}\uFF09` }, o));
        const now = await call("cask-update-failed", "cask-read", () => backend.getFile(repo, branch, file, o));
        if (!now || now.content !== want) throw new StageError("cask-update-failed", "\u66F8\u3044\u305F Cask \u304C\u8AAD\u307F\u623B\u3057\u3068\u9055\u3046", { step: "cask-verify", resumable: true });
      }
      ctx.save({ distribution: { reconciled: { cask: "match" } } });
      return { distribution: { reconciled: { cask: "match", fetch: "match" } } };
    }
  };
}

// service/src/executors.ts
import crypto6 from "node:crypto";
import fs8 from "node:fs";
import path5 from "node:path";

// tools/macbuild/src/lib/app-zip.ts
import fs5 from "node:fs";
import path3 from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw, createDeflateRaw } from "node:zlib";

// tools/macbuild/src/lib/errors.ts
var EXIT = Object.freeze({
  OK: 0,
  FAIL: 1,
  // build・署名・確かめの失敗
  USAGE: 2,
  // 使い方の誤り
  BUSY: 3,
  // 別の build が lock を持っている
  ENV: 4
  // host の設定の誤り・道具の不足
});
var UsageError = class extends Error {
  get exitCode() {
    return EXIT.USAGE;
  }
};

// tools/macbuild/src/lib/app-zip.ts
var ZIP32_MAX = 4294967295;
var CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 3988292384 ^ n >>> 1 : n >>> 1;
  return n >>> 0;
});
function crcUpdate(crc, bytes) {
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 255] ^ crc >>> 8;
  return crc >>> 0;
}
function invalid(message) {
  return new UsageError(`zip \u306E\u5F62\u304C\u4E0D\u6B63: ${message}`);
}
function readAt(fd, length, position, size) {
  if (!Number.isSafeInteger(position) || position < 0 || position + length > size) throw invalid("\u7BC4\u56F2\u5916");
  const b = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = fs5.readSync(fd, b, done, length - done, position + done);
    if (!n) throw invalid("\u9014\u4E2D\u3067\u7D42\u308F\u3063\u3066\u3044\u308B");
    done += n;
  }
  return b;
}
function checkExtra(extra) {
  let at = 0;
  while (at < extra.length) {
    if (at + 4 > extra.length) throw invalid("extra field");
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    if (id === 1) throw invalid("zip64 \u306F\u4F7F\u3048\u306A\u3044");
    at += 4 + length;
    if (at > extra.length) throw invalid("extra field");
  }
}
function entryName(bytes) {
  let name;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid("\u540D\u524D\u306F UTF-8 \u3067\u306A\u3051\u308C\u3070\u306A\u3089\u306A\u3044");
  }
  if (!name || /[\0\\]/.test(name) || name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw invalid("\u540D\u524D");
  const dir = name.endsWith("/");
  const parts = (dir ? name.slice(0, -1) : name).split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) throw invalid("\u540D\u524D\u306E\u6BB5");
  return { name, dir, parts };
}
function listZip(file, maxBytes, layout = "app") {
  const fd = fs5.openSync(file, "r");
  try {
    const size = fs5.fstatSync(fd).size;
    if (size > maxBytes) throw invalid("\u5927\u304D\u3055\u306E\u4E0A\u9650\u3092\u8D85\u3048\u305F");
    if (size < 22) throw invalid("\u7D42\u7AEF\u304C\u7121\u3044");
    const tailAt = Math.max(0, size - 22 - 65535);
    const tail = readAt(fd, size - tailAt, tailAt, size);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 101010256 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        end = i;
        break;
      }
    }
    if (end < 0) throw invalid("\u7D42\u7AEF\u304C\u7121\u3044");
    const e = tail.subarray(end);
    const count = e.readUInt16LE(10);
    const centralSize = e.readUInt32LE(12);
    const centralAt = e.readUInt32LE(16);
    if (e.readUInt16LE(4) || e.readUInt16LE(6) || e.readUInt16LE(8) !== count) throw invalid("\u5206\u5272 zip");
    if (!count || count === 65535 || centralAt === ZIP32_MAX || centralSize === ZIP32_MAX) throw invalid("\u7A7A\u304B zip64");
    if (centralAt + centralSize !== tailAt + end) throw invalid("central directory \u306E\u7BC4\u56F2");
    const entries = [];
    const names = /* @__PURE__ */ new Map();
    let at = centralAt;
    let expanded = 0;
    let root = null;
    const roots = [];
    const isAppName = (t) => t.endsWith(".app") && t !== ".app";
    for (let i = 0; i < count; i++) {
      const h = readAt(fd, 46, at, size);
      if (h.readUInt32LE(0) !== 33639248) throw invalid("central header");
      const flags = h.readUInt16LE(8);
      const method = h.readUInt16LE(10);
      if (flags & ~2062 || ![0, 8].includes(method)) throw invalid("\u6697\u53F7\u304B\u672A\u5BFE\u5FDC\u306E\u5727\u7E2E");
      const compressed = h.readUInt32LE(20);
      const length = h.readUInt32LE(24);
      const nameLength = h.readUInt16LE(28);
      const extraLength = h.readUInt16LE(30);
      const commentLength = h.readUInt16LE(32);
      const localAt = h.readUInt32LE(42);
      if ([compressed, length, localAt].includes(ZIP32_MAX) || h.readUInt16LE(34)) throw invalid("zip64 \u304B\u5206\u5272 zip");
      if (at + 46 + nameLength + extraLength + commentLength > centralAt + centralSize) throw invalid("central entry \u306E\u7BC4\u56F2");
      const rawName = readAt(fd, nameLength, at + 46, size);
      const entry = entryName(rawName);
      checkExtra(readAt(fd, extraLength, at + 46 + nameLength, size));
      const mode = h.readUInt32LE(38) >>> 16;
      const kind = mode & 61440;
      if (kind === 40960) throw invalid("symlink \u306F\u4F7F\u3048\u306A\u3044");
      if (kind && kind !== (entry.dir ? 16384 : 32768)) throw invalid("file \u306E\u7A2E\u985E");
      if (entry.dir && length !== 0) throw invalid("dir \u306B\u5185\u5BB9\u304C\u3042\u308B");
      const canonical = entry.parts.join("/").normalize("NFD").toLowerCase();
      if (names.has(canonical)) throw invalid("\u540D\u524D\u304C\u91CD\u8907\u3057\u3066\u3044\u308B");
      names.set(canonical, entry.dir);
      const top = entry.parts[0];
      if (layout === "apps" ? !isAppName(top) || entry.parts.length === 1 && !entry.dir : layout === "app" && !isAppName(top) || root !== null && root !== top || entry.parts.length === 1 && !entry.dir) throw invalid(layout === "app" ? "\u9802\u306F 1 \u3064\u306E Name.app/" : layout === "apps" ? "\u9802\u306F Name.app/ \u3060\u3051" : "\u9802\u306F 1 \u3064\u306E dir");
      if (!roots.includes(top)) roots.push(top);
      root = top;
      expanded += length;
      if (expanded > maxBytes) throw invalid("\u5C55\u958B\u5F8C\u306E\u5927\u304D\u3055\u306E\u4E0A\u9650\u3092\u8D85\u3048\u305F");
      const local = readAt(fd, 30, localAt, size);
      if (local.readUInt32LE(0) !== 67324752 || local.readUInt16LE(6) !== flags || local.readUInt16LE(8) !== method) throw invalid("local header \u304C\u4E00\u81F4\u3057\u306A\u3044");
      const ln = local.readUInt16LE(26), le = local.readUInt16LE(28);
      if (!readAt(fd, ln, localAt + 30, size).equals(rawName)) throw invalid("local \u306E\u540D\u524D\u304C\u4E00\u81F4\u3057\u306A\u3044");
      checkExtra(readAt(fd, le, localAt + 30 + ln, size));
      const dataAt = localAt + 30 + ln + le;
      if (dataAt + compressed > centralAt) throw invalid("payload \u306E\u7BC4\u56F2");
      if (!(flags & 8) && (local.readUInt32LE(14) !== h.readUInt32LE(16) || local.readUInt32LE(18) !== compressed || local.readUInt32LE(22) !== length)) throw invalid("local \u306E\u5927\u304D\u3055\u304B CRC \u304C\u4E00\u81F4\u3057\u306A\u3044");
      entries.push({ ...entry, mode, method, compressed, length, crc: h.readUInt32LE(16), localAt, dataAt });
      at += 46 + nameLength + extraLength + commentLength;
    }
    if (at !== centralAt + centralSize) throw invalid("central directory \u306E\u9577\u3055");
    for (const entry of entries) {
      for (let i = 1; i < entry.parts.length; i++) {
        const parent = entry.parts.slice(0, i).join("/").normalize("NFD").toLowerCase();
        if (names.get(parent) === false) throw invalid("file \u3092\u89AA dir \u306B\u3057\u3066\u3044\u308B");
      }
    }
    const ranges = [...entries].sort((a, b) => a.localAt - b.localAt);
    for (let i = 1; i < ranges.length; i++) {
      if (ranges[i].localAt < ranges[i - 1].dataAt + ranges[i - 1].compressed) throw invalid("payload \u306E\u7BC4\u56F2\u304C\u91CD\u306A\u308B");
    }
    return { root: roots[0] ?? root, roots, entries };
  } finally {
    fs5.closeSync(fd);
  }
}
async function inspectZip(file, { maxBytes = 4 * 1024 ** 3, destination, layout = "app" } = {}) {
  const archive = listZip(file, maxBytes, layout);
  for (const entry of archive.entries) {
    const target = destination ? path3.resolve(destination, ...entry.parts) : null;
    if (target && !target.startsWith(path3.resolve(destination) + path3.sep)) throw invalid("\u5C55\u958B\u5148\u306E\u5916");
    if (target) fs5.mkdirSync(entry.dir ? target : path3.dirname(target), { recursive: true, mode: 448 });
    let length = 0, crc = 4294967295;
    const check = new Transform({
      transform(chunk, encoding, callback) {
        length += chunk.length;
        if (length > entry.length || length > maxBytes) return callback(invalid("\u5C55\u958B\u5F8C\u306E\u5927\u304D\u3055"));
        crc = crcUpdate(crc, chunk);
        callback(null, chunk);
      }
    });
    const sink = target && !entry.dir ? fs5.createWriteStream(target, { flags: "wx", mode: 384 }) : new Writable({ write(chunk, encoding, callback) {
      callback();
    } });
    const input = entry.compressed ? fs5.createReadStream(file, { start: entry.dataAt, end: entry.dataAt + entry.compressed - 1 }) : Readable.from([]);
    try {
      if (entry.method === 8) await pipeline(input, createInflateRaw(), check, sink);
      else await pipeline(input, check, sink);
    } catch (error) {
      if (error instanceof UsageError) throw error;
      if (String(error.code || "").startsWith("Z_")) throw invalid("\u5727\u7E2E\u30C7\u30FC\u30BF");
      throw error;
    }
    if (length !== entry.length || (crc ^ 4294967295) >>> 0 !== entry.crc) throw invalid("\u9577\u3055\u304B CRC \u304C\u4E00\u81F4\u3057\u306A\u3044");
    if (target && !entry.dir) fs5.chmodSync(target, entry.mode & 511 || 384);
  }
  return archive;
}
async function packApp(app, output) {
  const items = [];
  const walk = (p, name) => {
    const st = fs5.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile() && !st.isDirectory()) throw invalid("\u518D zip \u306E file \u306E\u7A2E\u985E");
    items.push({ p, name: name + (st.isDirectory() ? "/" : ""), dir: st.isDirectory(), mode: st.mode });
    if (st.isDirectory()) for (const namePart of fs5.readdirSync(p).sort()) walk(path3.join(p, namePart), name + "/" + namePart);
  };
  for (const a of Array.isArray(app) ? app : [app]) walk(a, path3.basename(a));
  if (items.length >= 65535) throw invalid("\u518D zip \u306B zip64 \u304C\u5FC5\u8981");
  const fd = fs5.openSync(output, "wx", 384);
  let offset = 0;
  const central = [];
  const write = (b) => {
    if (offset + b.length >= ZIP32_MAX) throw invalid("\u518D zip \u306B zip64 \u304C\u5FC5\u8981");
    let at = 0;
    while (at < b.length) {
      const n = fs5.writeSync(fd, b, at, b.length - at);
      if (!n) throw new Error("zip \u3092\u66F8\u3051\u306A\u3044");
      at += n;
    }
    offset += b.length;
  };
  try {
    for (const item of items) {
      const name = Buffer.from(item.name, "utf8");
      if (name.length > 65535) throw invalid("\u540D\u524D\u304C\u9577\u3059\u304E\u308B");
      const localAt = offset;
      const h = Buffer.alloc(30);
      h.writeUInt32LE(67324752, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(2056, 6);
      h.writeUInt16LE(item.dir ? 0 : 8, 8);
      h.writeUInt16LE(33, 12);
      h.writeUInt16LE(name.length, 26);
      write(h);
      write(name);
      const dataAt = offset;
      let length = 0, crc = 4294967295;
      if (!item.dir) {
        const check = new Transform({ transform(chunk, encoding, callback) {
          length += chunk.length;
          if (length >= ZIP32_MAX) return callback(invalid("\u518D zip \u306B zip64 \u304C\u5FC5\u8981"));
          crc = crcUpdate(crc, chunk);
          callback(null, chunk);
        } });
        const sink = new Writable({ write(chunk, encoding, callback) {
          try {
            write(chunk);
            callback();
          } catch (error) {
            callback(error);
          }
        } });
        await pipeline(fs5.createReadStream(item.p), check, createDeflateRaw(), sink);
      }
      crc = (crc ^ 4294967295) >>> 0;
      const compressed = offset - dataAt;
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(134695760, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(compressed, 8);
      descriptor.writeUInt32LE(length, 12);
      write(descriptor);
      const c = Buffer.alloc(46);
      c.writeUInt32LE(33639248, 0);
      c.writeUInt16LE(788, 4);
      c.writeUInt16LE(20, 6);
      c.writeUInt16LE(2056, 8);
      c.writeUInt16LE(item.dir ? 0 : 8, 10);
      c.writeUInt16LE(33, 14);
      c.writeUInt32LE(crc, 16);
      c.writeUInt32LE(compressed, 20);
      c.writeUInt32LE(length, 24);
      c.writeUInt16LE(name.length, 28);
      c.writeUInt32LE((item.mode & 65535) * 65536 + (item.dir ? 16 : 0) >>> 0, 38);
      c.writeUInt32LE(localAt, 42);
      central.push(c, name);
    }
    const centralAt = offset;
    for (const bytes of central) write(bytes);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(101010256, 0);
    end.writeUInt16LE(items.length, 8);
    end.writeUInt16LE(items.length, 10);
    end.writeUInt32LE(offset - centralAt, 12);
    end.writeUInt32LE(centralAt, 16);
    write(end);
    return output;
  } finally {
    fs5.closeSync(fd);
  }
}

// tools/macbuild/src/lib/codesign.ts
var codesign_exports = {};
__export(codesign_exports, {
  CODESIGN: () => CODESIGN,
  PRESERVE: () => PRESERVE,
  describe: () => describe,
  leafSha256: () => leafSha256,
  parseDescribe: () => parseDescribe,
  sign: () => sign,
  signArgs: () => signArgs,
  verify: () => verify,
  verifyArgs: () => verifyArgs
});
import crypto4 from "node:crypto";
import fs6 from "node:fs";
import os2 from "node:os";
import path4 from "node:path";

// tools/macbuild/src/lib/proc.ts
import { spawn, spawnSync } from "node:child_process";
function runSync(cmd, args, { cwd, env, timeout = 6e4 } = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    env,
    timeout,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
  return {
    ok: !r.error && r.status === 0,
    status: r.status,
    signal: r.signal,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    error: r.error || null
  };
}
var MAX_PENDING = 256 * 1024;
function firstLine2(text) {
  const line = String(text || "").split("\n").map((s) => s.trim()).find((s) => s !== "");
  return line ? line.slice(0, 300) : null;
}

// tools/macbuild/src/lib/codesign.ts
var CODESIGN = "codesign";
var TIMEOUT = 10 * 6e4;
var PRESERVE = "--preserve-metadata=entitlements,flags,runtime";
function failure(r) {
  const lines = String(r.stderr || "").split("\n").map((s) => s.trim()).filter((s) => s !== "" && !/: replacing existing signature$/.test(s));
  if (lines.length) return lines.slice(-3).join("; ").slice(0, 600);
  return firstLine2(r.error && r.error.message) || `\u7D42\u4E86 code ${r.status}`;
}
function isDir(p) {
  try {
    return fs6.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function signArgs(target, { identity, entitlements, noTimestamp, runtime, keychain, preserve = true } = {}) {
  const id = identity || "-";
  const args = ["--force", "--sign", id];
  if (preserve) args.push(PRESERVE);
  if (runtime === true) args.push("--options", "runtime");
  if (id !== "-") args.push(noTimestamp ? "--timestamp=none" : "--timestamp");
  if (id !== "-" && keychain) args.push("--keychain", keychain);
  if (entitlements) args.push("--entitlements", entitlements);
  args.push(target);
  return args;
}
function sign(target, opts = {}) {
  const r = runSync(CODESIGN, signArgs(target, opts), { env: opts.env, timeout: TIMEOUT });
  return { ok: r.ok, message: r.ok ? null : failure(r) };
}
function verifyArgs(target) {
  const args = ["--verify", "--strict", "--verbose=2"];
  if (isDir(target)) args.splice(1, 0, "--deep");
  args.push(target);
  return args;
}
function verify(target, { env } = {}) {
  const r = runSync(CODESIGN, verifyArgs(target), { env, timeout: TIMEOUT });
  return { ok: r.ok, message: r.ok ? null : failure(r) };
}
function parseDescribe(text) {
  const out = { kind: "unknown", identifier: null, format: null, runtime: false };
  if (/code object is not signed at all/.test(text)) {
    out.kind = "unsigned";
    return out;
  }
  const field = (name) => {
    const m = text.match(new RegExp(`^${name}=(.*)$`, "m"));
    return m ? m[1].trim() : null;
  };
  out.identifier = field("Identifier");
  out.format = field("Format");
  const flags = (text.match(/^CodeDirectory .*flags=0x[0-9a-f]+\(([^)]*)\)/m) || [])[1] || "";
  out.runtime = flags.split(",").includes("runtime");
  if (field("Signature") === "adhoc" || flags.split(",").includes("adhoc")) out.kind = "adhoc";
  else if (/^Authority=/m.test(text)) out.kind = "certificate";
  return out;
}
function describe(target, { env } = {}) {
  const r = runSync(CODESIGN, ["-dv", "--verbose=2", target], { env, timeout: 6e4 });
  return parseDescribe(`${r.stderr}
${r.stdout}`);
}
function leafSha256(target, { env, dir } = {}) {
  let base = null;
  try {
    base = fs6.mkdtempSync(path4.join(dir ?? os2.tmpdir(), "leaf-"));
    const r = runSync(CODESIGN, ["-d", `--extract-certificates=${path4.join(base, "c")}`, target], { env, timeout: 6e4 });
    if (!r.ok) return null;
    return crypto4.createHash("sha256").update(fs6.readFileSync(path4.join(base, "c0"))).digest("hex");
  } catch {
    return null;
  } finally {
    if (base) fs6.rmSync(base, { recursive: true, force: true });
  }
}

// service/src/minisign.ts
import crypto5 from "node:crypto";
import fs7 from "node:fs";
var PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
var SPKI = Buffer.from("302a300506032b6570032100", "hex");
var SK_BYTES = 158;
var MAX_LOG2_N = 20;
var MinisignError = class extends Error {
};
var bad2 = (m) => new MinisignError(m);
function linesOf(input, what) {
  let s = String(input).trim();
  if (!s.startsWith("untrusted comment:")) {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(s)) throw bad2(`${what} \u306E\u5F62\u304C\u9055\u3046`);
    s = Buffer.from(s, "base64").toString("utf8").trim();
  }
  if (!s.startsWith("untrusted comment:")) throw bad2(`${what} \u306E\u5F62\u304C\u9055\u3046`);
  return s.split(/\r?\n/);
}
function b64(line, bytes, what) {
  if (typeof line !== "string" || !/^[A-Za-z0-9+/]+=*$/.test(line.trim())) throw bad2(`${what} \u306E\u5F62\u304C\u9055\u3046`);
  const b = Buffer.from(line.trim(), "base64");
  if (b.length !== bytes) throw bad2(`${what} \u306E\u9577\u3055\u304C\u9055\u3046`);
  return b;
}
function scryptParams(opslimit, memlimit) {
  let ops = BigInt(opslimit);
  const mem = BigInt(memlimit);
  if (ops < 32768n) ops = 32768n;
  const r = 8n;
  let log2 = 1n;
  let p = 1n;
  if (ops < mem / 32n) {
    const maxN = ops / (r * 4n);
    for (; log2 < 63n; log2++) if (1n << log2 > maxN / 2n) break;
  } else {
    const maxN = mem / (r * 128n);
    for (; log2 < 63n; log2++) if (1n << log2 > maxN / 2n) break;
    let maxrp = ops / 4n / (1n << log2);
    if (maxrp > 0x3fffffffn) maxrp = 0x3fffffffn;
    p = maxrp / r;
  }
  if (log2 > BigInt(MAX_LOG2_N) || p < 1n || p > 16n) throw bad2("\u79D8\u5BC6\u9375\u306E KDF \u306E\u5024\u304C\u53D7\u3051\u4ED8\u3051\u308B\u7BC4\u56F2\u306E\u5916");
  return { N: 2 ** Number(log2), r: Number(r), p: Number(p) };
}
var privateOf = (seed) => crypto5.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: "der", type: "pkcs8" });
var publicOf = (pk) => crypto5.createPublicKey({ key: Buffer.concat([SPKI, pk]), format: "der", type: "spki" });
var rawPublic = (priv) => crypto5.createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(SPKI.length);
function readSecretKey(input, password = "") {
  const lines = linesOf(input, "\u79D8\u5BC6\u9375");
  const raw = b64(lines[1], SK_BYTES, "\u79D8\u5BC6\u9375");
  if (raw.subarray(0, 2).toString("latin1") !== "Ed") throw bad2("\u79D8\u5BC6\u9375\u306E\u65B9\u5F0F\u304C\u9055\u3046");
  const kdf = raw.subarray(2, 4);
  const body = Buffer.from(raw.subarray(54));
  if (kdf.toString("latin1") === "Sc") {
    const { N, r, p } = scryptParams(raw.readBigUInt64LE(38), raw.readBigUInt64LE(46));
    const stream = crypto5.scryptSync(Buffer.from(String(password), "utf8"), raw.subarray(6, 38), body.length, { N, r, p, maxmem: 128 * N * r * (p + 1) + (1 << 20) });
    for (let i = 0; i < body.length; i++) body[i] ^= stream[i];
    stream.fill(0);
  } else if (!(kdf[0] === 0 && kdf[1] === 0)) {
    throw bad2("\u79D8\u5BC6\u9375\u306E KDF \u304C\u9055\u3046");
  }
  const keyId = Buffer.from(body.subarray(0, 8));
  const seed = body.subarray(8, 40);
  const pk = Buffer.from(body.subarray(40, 72));
  let key;
  try {
    key = privateOf(seed);
  } finally {
  }
  const ok = crypto5.timingSafeEqual(rawPublic(key), pk);
  body.fill(0);
  if (!ok) throw bad2("\u79D8\u5BC6\u9375\u304C\u8AAD\u3081\u306A\u3044\uFF08password \u304C\u9055\u3046\u304B\u3001\u58CA\u308C\u3066\u3044\u308B\uFF09");
  return { keyId, key, publicKey: pk };
}
function readPublicKey(input) {
  const lines = linesOf(input, "\u516C\u958B\u9375");
  const raw = b64(lines[1], 42, "\u516C\u958B\u9375");
  if (raw.subarray(0, 2).toString("latin1") !== "Ed") throw bad2("\u516C\u958B\u9375\u306E\u65B9\u5F0F\u304C\u9055\u3046");
  return { keyId: Buffer.from(raw.subarray(2, 10)), publicKey: Buffer.from(raw.subarray(10)) };
}
function blake2b(file) {
  const h = crypto5.createHash("blake2b512");
  const fd = fs7.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (; ; ) {
      const n = fs7.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs7.closeSync(fd);
  }
  return h.digest();
}
function signFile(file, secret, { fileName, timestamp = Math.floor(Date.now() / 1e3) } = {}) {
  const name = String(fileName ?? "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(name)) throw bad2("\u7F72\u540D\u306B\u66F8\u304F file \u306E\u540D\u524D\u304C\u4E0D\u6B63");
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw bad2("\u7F72\u540D\u306B\u66F8\u304F\u6642\u523B\u304C\u4E0D\u6B63");
  const sig = crypto5.sign(null, blake2b(file), secret.key);
  const comment = `timestamp:${timestamp}	file:${name}`;
  const global = crypto5.sign(null, Buffer.concat([sig, Buffer.from(comment, "utf8")]), secret.key);
  const text = `untrusted comment: signature from tauri secret key
${Buffer.concat([Buffer.from("ED"), secret.keyId, sig]).toString("base64")}
trusted comment: ${comment}
${global.toString("base64")}
`;
  return { text, encoded: Buffer.from(text, "utf8").toString("base64"), trustedComment: comment };
}
function verifyFile(file, signature, publicKey) {
  const pub = typeof publicKey === "string" ? readPublicKey(publicKey) : publicKey;
  const lines = linesOf(signature, "\u7F72\u540D");
  const raw = b64(lines[1], 74, "\u7F72\u540D");
  const alg = raw.subarray(0, 2).toString("latin1");
  if (alg !== "ED" && alg !== "Ed") throw bad2("\u7F72\u540D\u306E\u65B9\u5F0F\u304C\u9055\u3046");
  if (!raw.subarray(2, 10).equals(pub.keyId)) throw bad2("\u7F72\u540D\u306E\u9375\u306E\u756A\u53F7\u304C\u516C\u958B\u9375\u3068\u9055\u3046");
  if (typeof lines[2] !== "string" || !lines[2].startsWith("trusted comment: ")) throw bad2("\u7F72\u540D\u306E\u5F62\u304C\u9055\u3046");
  const comment = lines[2].slice("trusted comment: ".length);
  const global = b64(lines[3], 64, "\u7F72\u540D");
  const sig = raw.subarray(10);
  const key = publicOf(pub.publicKey);
  const message = alg === "ED" ? blake2b(file) : fs7.readFileSync(file);
  if (!crypto5.verify(null, message, key, sig)) throw bad2("\u7F72\u540D\u304C file \u3068\u5408\u308F\u306A\u3044");
  if (!crypto5.verify(null, Buffer.concat([sig, Buffer.from(comment, "utf8")]), key, global)) throw bad2("\u7F72\u540D\u306E trusted comment \u304C\u5408\u308F\u306A\u3044");
  return { trustedComment: comment, prehashed: alg === "ED" };
}

// service/src/executors.ts
var ZIP_LIMIT = 4294967295 - 1;
var LAYOUT = { "app-archive": "app", "cli-archive": "dir" };
var MACHO = /* @__PURE__ */ new Set([4277009102, 4277009103, 3472551422, 3489328638, 3405691582, 3405691583, 3199925962, 3216703178]);
var KEY_MISSING_RE = /no identity found|errSecInternalComponent|User interaction is not allowed|item could not be found/i;
function isMachO(file) {
  const b = Buffer.alloc(8);
  let fd;
  try {
    fd = fs8.openSync(file, "r");
    if (fs8.readSync(fd, b, 0, 8, 0) < 8) return false;
  } catch {
    return false;
  } finally {
    if (fd !== void 0) fs8.closeSync(fd);
  }
  const magic = b.readUInt32BE(0);
  if (!MACHO.has(magic)) return false;
  if (magic === 3405691582 || magic === 3405691583) return b.readUInt32BE(4) < 64;
  return true;
}
function machOFiles(base) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs8.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const p = path5.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile() && isMachO(p)) out.push(r);
    }
  };
  walk(base, "");
  return out.sort((a, b) => b.split("/").length - a.split("/").length || (a < b ? -1 : 1));
}
function sha256File3(file) {
  return new Promise((resolve, reject) => {
    const h = crypto6.createHash("sha256");
    fs8.createReadStream(file).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });
}
function matchingIdentities(text) {
  const s = String(text);
  const from = s.indexOf("Matching identities");
  if (from < 0) return [];
  const to = s.indexOf("Valid identities only", from);
  const out = [];
  for (const m of s.slice(from, to < 0 ? void 0 : to).matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"[^"\n]*"(.*)$/gm)) out.push({ sha1: m[1], note: m[2].trim() });
  return out;
}
function createExecutors({ config, tool = codesign_exports, platform = process.platform } = {}) {
  const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME ?? "", LANG: "C" };
  const kc = config.signing ?? null;
  const keyEnv = kc ? { ...env, HOME: kc.home } : env;
  const workOf = (ctx) => path5.join(config.dataDir, "work", ctx.job.id);
  const limitOf = (project) => Math.min(project.maxBytes * 8, ZIP_LIMIT);
  function layoutOf(ctx) {
    const layout = LAYOUT[ctx.input.kind] === "app" && ctx.project.output?.apps ? "apps" : LAYOUT[ctx.input.kind];
    if (!layout) throw new StageError("archive-invalid", "\u3053\u306E\u7A2E\u985E\u306E\u5165\u529B\u306F\u7F72\u540D\u306E\u5BFE\u8C61\u3067\u306A\u3044", { resumable: false });
    return layout;
  }
  function planOf2(project) {
    const method = project.signing.method;
    if (method === "adhoc") return { method, identity: null, sha256: null, expected: "adhoc", env, redact: (s2) => String(s2) };
    const s = project.signing;
    const name = typeof s.identity === "string" ? s.identity : "";
    const sha1 = typeof s.certSha1 === "string" ? s.certSha1.toUpperCase() : "";
    const sha256 = typeof s.certSha256 === "string" ? s.certSha256.toLowerCase() : "";
    const hide = [[name, "<identity>"], [sha1, "<identity>"], [kc?.keychain, "<keychain>"], [kc?.secretFile, "<secret-file>"]].filter(([v]) => typeof v === "string" && v.length >= 4);
    const redact = (t) => hide.reduce((a, [v, to]) => a.split(v).join(to), String(t));
    return { method, identity: sha1, sha256, expected: "certificate", env: keyEnv, redact };
  }
  function openKey(plan) {
    if (plan.method === "adhoc") return;
    const gone = (why, step) => new StageError("signing-key-unavailable", `\u767B\u9332\u3055\u308C\u305F\u65B9\u5F0F\uFF08${plan.method}\uFF09\u306E\u9375\u304C\u4F7F\u3048\u306A\u3044: ${why}`, { step, resumable: true });
    if (!kc) throw gone("\u7F72\u540D\u5C02\u7528\u306E keychain \u304C\u7BA1\u7406\u8A2D\u5B9A\u306B\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044", "keychain-config");
    if (!plan.identity || !plan.sha256) throw gone("\u8A3C\u660E\u66F8\u306E\u6307\u7D0B\u304C\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044", "keychain-config");
    const u = runSync(kc.helper, ["unlock", kc.keychain, kc.secretFile], { env: plan.env, timeout: 6e4 });
    if (!u.ok) throw gone("\u7F72\u540D\u5C02\u7528\u306E keychain \u3092\u89E3\u9320\u3067\u304D\u306A\u3044", "keychain-unlock");
    const r = runSync("security", ["find-identity", "-p", "codesigning", kc.keychain], { env: plan.env, timeout: 6e4 });
    const ids = r.ok ? matchingIdentities(r.stdout) : [];
    if (ids.length !== 1 || ids[0].sha1 !== plan.identity) throw gone("\u7F72\u540D\u5C02\u7528\u306E keychain \u306E identity \u304C\u3001\u767B\u9332\u3055\u308C\u305F\u6307\u7D0B\u306E 1 \u4EF6\u3060\u3051\u3067\u306F\u306A\u3044", "find-identity");
    if (/CERT_EXPIRED|CERT_NOT_VALID_YET/.test(ids[0].note)) throw gone("\u8A3C\u660E\u66F8\u304C\u6709\u52B9\u671F\u9593\u306E\u5916", "find-identity");
  }
  function closeKey(plan) {
    if (plan.method === "adhoc" || !kc) return true;
    return runSync(kc.helper, ["lock", kc.keychain], { env: plan.env, timeout: 6e4 }).ok;
  }
  async function extract(ctx, destination) {
    fs8.rmSync(destination, { recursive: true, force: true });
    fs8.mkdirSync(destination, { recursive: true, mode: 448 });
    return inspectZip(ctx.input.path, { maxBytes: limitOf(ctx.project), destination, layout: layoutOf(ctx) });
  }
  function rootsOf(ctx, archive) {
    if (layoutOf(ctx) !== "apps") return [archive.root];
    const want = ctx.project.output.apps;
    const got = [...archive.roots ?? []].sort();
    if (got.length !== want.length || [...want].sort().some((a, i) => a !== got[i])) throw new StageError("archive-invalid", "\u9802\u306E app \u304C\u767B\u9332\u3068\u9055\u3046", { resumable: false });
    return [...want];
  }
  function asArchiveError(e) {
    if (e instanceof UsageError) return new StageError("archive-invalid", e.message, { resumable: false });
    return e;
  }
  async function signTree(ctx) {
    if (platform !== "darwin") throw new StageError("signing-key-unavailable", "mac\uFF08darwin\uFF09\u3067\u3057\u304B\u7F72\u540D\u3067\u304D\u306A\u3044", { resumable: true });
    const plan = planOf2(ctx.project);
    let state;
    try {
      openKey(plan);
      state = await signUnlocked(ctx, plan);
    } catch (e) {
      if (!closeKey(plan) && e instanceof StageError) e.message = `${e.message}\uFF08\u7F72\u540D\u5C02\u7528\u306E keychain \u306E\u65BD\u9320\u306B\u3082\u5931\u6557\uFF09`;
      throw e;
    }
    if (!closeKey(plan)) throw new StageError("signing-failed", "\u7F72\u540D\u5C02\u7528\u306E keychain \u3092\u65BD\u9320\u3067\u304D\u306A\u3044", { step: "keychain-lock", resumable: true });
    return state;
  }
  async function signUnlocked(ctx, plan) {
    const w = workOf(ctx);
    const tree = path5.join(w, "tree");
    fs8.rmSync(path5.join(w, "signed.json"), { force: true });
    let archive;
    try {
      archive = await extract(ctx, tree);
    } catch (e) {
      throw asArchiveError(e);
    }
    const layout = layoutOf(ctx);
    const roots = rootsOf(ctx, archive);
    const perRoot = roots.map((root) => machOFiles(path5.join(tree, root)).map((r) => `${root}/${r}`));
    if (perRoot.some((f) => f.length === 0)) throw new StageError("archive-invalid", "\u7F72\u540D\u3059\u308B\u5B9F\u884C file\uFF08Mach-O\uFF09\u304C\u7121\u3044", { resumable: false });
    const files = perRoot.flat();
    if (files.length === 0) throw new StageError("archive-invalid", "\u7F72\u540D\u3059\u308B\u5B9F\u884C file\uFF08Mach-O\uFF09\u304C\u7121\u3044", { resumable: false });
    const targets = layout === "dir" ? files : roots.flatMap((root, i) => [...perRoot[i], root]);
    for (const rel of targets) {
      if (ctx.signal.aborted) throw new StageError("interrupted", "\u4E2D\u65AD", { resumable: true });
      const s = tool.sign(path5.join(tree, rel), { identity: plan.identity ?? "-", keychain: plan.method === "adhoc" ? void 0 : kc.keychain, noTimestamp: plan.method !== "developer-id", runtime: ctx.project.signing.runtime === true, env: plan.env });
      if (!s.ok) {
        const msg = plan.redact(s.message ?? "");
        if (plan.method !== "adhoc" && KEY_MISSING_RE.test(msg)) throw new StageError("signing-key-unavailable", `\u767B\u9332\u3055\u308C\u305F\u65B9\u5F0F\uFF08${plan.method}\uFF09\u306E\u9375\u304C\u4F7F\u3048\u306A\u3044: ${msg}`, { step: "codesign", resumable: true });
        throw new StageError("signing-failed", `\u7F72\u540D\u304C\u5931\u6557: ${msg}`, { step: "codesign", resumable: true });
      }
    }
    const state = { root: roots[0], roots, layout, files, targets };
    fs8.writeFileSync(path5.join(w, "signed.json"), JSON.stringify(state), { mode: 384 });
    return state;
  }
  function readSigned(ctx) {
    try {
      const s = JSON.parse(fs8.readFileSync(path5.join(workOf(ctx), "signed.json"), "utf8"));
      return fs8.existsSync(path5.join(workOf(ctx), "tree", s.root)) ? s : null;
    } catch {
      return null;
    }
  }
  function checkTree(ctx, base, state) {
    const plan = planOf2(ctx.project);
    const want = ctx.project.signing;
    const mismatch = (m) => new StageError("signature-mismatch", m, { step: "codesign-verify", resumable: true });
    for (const rel of state.targets) {
      const p = path5.join(base, rel);
      const v = tool.verify(p, { env: plan.env });
      if (!v.ok) throw mismatch(`\u7F72\u540D\u306E\u78BA\u304B\u3081\u304C\u901A\u3089\u306A\u3044: ${plan.redact(v.message ?? "")}`);
      const d = tool.describe(p, { env: plan.env });
      if (d.kind !== plan.expected) throw mismatch(`\u7F72\u540D\u304C ${plan.expected} \u3067\u306A\u3044\uFF08${d.kind}\uFF09`);
      if (plan.sha256 && tool.leafSha256(p, { env: plan.env, dir: workOf(ctx) }) !== plan.sha256) throw mismatch("\u7F72\u540D\u3057\u305F\u8A3C\u660E\u66F8\u304C\u767B\u9332\u3055\u308C\u305F\u6307\u7D0B\u3068\u9055\u3046");
      if (typeof want.runtime === "boolean" && d.runtime !== want.runtime) throw mismatch("hardened runtime \u306E flag \u304C\u767B\u9332\u3068\u9055\u3046");
      if (rel === state.root && typeof want.identifier === "string" && d.identifier !== want.identifier) throw mismatch("identifier \u304C\u767B\u9332\u3068\u9055\u3046");
    }
    if (ctx.project.arch) {
      const expected = [...ctx.project.arch].sort().join(" ");
      for (const rel of state.files) {
        const r = runSync("lipo", ["-archs", path5.join(base, rel)], { env, timeout: 6e4 });
        const got = r.ok ? r.stdout.trim().split(/\s+/).sort().join(" ") : "";
        if (got !== expected) throw new StageError("arch-mismatch", `\u30A2\u30FC\u30AD\u30C6\u30AF\u30C1\u30E3\u304C\u767B\u9332\u3068\u9055\u3046\uFF08${got || "\u8AAD\u3081\u306A\u3044"}\uFF09`, { step: "lipo", resumable: false });
      }
    }
  }
  function outputOf(ctx) {
    const o = ctx.project.output ?? {};
    const format = o.format === "dmg" || o.format === "tar.gz" ? o.format : "zip";
    const name = (typeof o.name === "string" ? o.name : `${ctx.projectId}-{version}-signed.${format}`).replaceAll("{version}", ctx.job.version);
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(name) || name.includes("..")) throw new StageError("signature-mismatch", "\u914D\u308B\u7269\u306E\u540D\u524D\u304C\u4E0D\u6B63", { step: "output-name", resumable: false });
    return { format, name, volumeName: typeof o.volumeName === "string" ? o.volumeName : null };
  }
  function packDmg(ctx, state, out, volumeName) {
    const w = workOf(ctx);
    const tree = path5.join(w, "tree");
    const fail = (step, r2, resumable = true) => new StageError("signature-mismatch", `dmg \u306E\u68B1\u5305\u304C\u5931\u6557\uFF08${step}\uFF09: ${String(r2 && (r2.stderr || r2.message) || "").trim().slice(-300)}`, { step, resumable });
    if (state.layout !== "app" && state.layout !== "apps") throw fail("dmg-layout", null, false);
    const roots = state.roots ?? [state.root];
    const entries = fs8.readdirSync(tree);
    if (entries.length !== roots.length || roots.some((x) => !entries.includes(x))) throw fail("dmg-layout", null, false);
    const mnt = path5.join(w, "check");
    const detach = () => {
      if (runSync("hdiutil", ["detach", "-quiet", mnt], { env, timeout: 12e4 }).ok) return true;
      return runSync("hdiutil", ["detach", "-quiet", "-force", mnt], { env, timeout: 12e4 }).ok;
    };
    if (fs8.existsSync(mnt)) detach();
    fs8.rmSync(mnt, { recursive: true, force: true });
    const vol = volumeName ?? state.root.replace(/\.app$/, "");
    let src = tree;
    let r;
    const stage = path5.join(w, "stage");
    fs8.rmSync(stage, { recursive: true, force: true });
    if (state.layout === "apps") {
      fs8.mkdirSync(stage, { recursive: true, mode: 448 });
      for (const root of roots) {
        r = runSync("ditto", [path5.join(tree, root), path5.join(stage, root)], { env, timeout: 9e5 });
        if (!r.ok) throw fail("dmg-stage", r);
      }
      fs8.symlinkSync("/Applications", path5.join(stage, "Applications"));
      src = stage;
    }
    r = runSync("hdiutil", ["create", "-quiet", "-volname", vol, "-srcfolder", src, "-format", "UDZO", "-ov", out], { env, timeout: 9e5 });
    fs8.rmSync(stage, { recursive: true, force: true });
    if (!r.ok) throw fail("dmg-create", r);
    r = runSync("hdiutil", ["verify", "-quiet", out], { env, timeout: 6e5 });
    if (!r.ok) throw fail("dmg-verify", r);
    fs8.mkdirSync(mnt, { recursive: true, mode: 448 });
    r = runSync("hdiutil", ["attach", "-quiet", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mnt, out], { env, timeout: 3e5 });
    if (!r.ok) {
      fs8.rmSync(mnt, { recursive: true, force: true });
      throw fail("dmg-attach", r);
    }
    let detached = false;
    try {
      checkTree(ctx, mnt, state);
    } finally {
      detached = detach();
      if (detached) fs8.rmSync(mnt, { recursive: true, force: true });
    }
    if (!detached) throw fail("dmg-detach", null);
  }
  function packUpdater(ctx, state, outDir, up) {
    const w = workOf(ctx);
    const fail = (step, m, resumable = true) => new StageError("signature-mismatch", `\u66F4\u65B0\u30A2\u30BB\u30C3\u30C8\u306E\u68B1\u5305\u304C\u5931\u6557\uFF08${step}\uFF09: ${String(m || "").trim().slice(-300)}`, { step, resumable });
    const tgz = path5.join(outDir, up.archive);
    const tenv = { ...env, COPYFILE_DISABLE: "1" };
    let r = runSync("tar", ["-czf", tgz, "--uid", "0", "--gid", "0", "--numeric-owner", "-C", path5.join(w, "tree"), state.root], { env: tenv, timeout: 9e5 });
    if (!r.ok) throw fail("updater-tar", r.stderr || r.message);
    const check = path5.join(w, "check");
    fs8.rmSync(check, { recursive: true, force: true });
    fs8.mkdirSync(check, { recursive: true, mode: 448 });
    try {
      r = runSync("tar", ["-xzf", tgz, "-C", check], { env: tenv, timeout: 9e5 });
      if (!r.ok) throw fail("updater-extract", r.stderr || r.message);
      const own = (rel) => rel === state.root || rel.startsWith(`${state.root}/`);
      checkTree(ctx, check, { ...state, files: state.files.filter(own), targets: state.targets.filter(own) });
    } finally {
      fs8.rmSync(check, { recursive: true, force: true });
    }
    let sig;
    try {
      const password = up.passwordFile ? fs8.readFileSync(up.passwordFile, "utf8").replace(/\r?\n$/, "") : "";
      const secret = readSecretKey(fs8.readFileSync(up.keyFile, "utf8"), password);
      sig = signFile(tgz, secret, { fileName: up.archive });
      verifyFile(tgz, sig.encoded, up.publicKey);
    } catch (e) {
      throw new StageError("signing-key-unavailable", `\u66F4\u65B0\u30A2\u30BB\u30C3\u30C8\u306E\u7F72\u540D\u306E\u9375\u304C\u4F7F\u3048\u306A\u3044: ${e instanceof MinisignError ? e.message : "\u9375\u306E file \u304C\u8AAD\u3081\u306A\u3044"}`, { step: "updater-key", resumable: true });
    }
    fs8.writeFileSync(`${tgz}.sig`, sig.encoded, { mode: 384 });
    const manifest = { version: ctx.job.version, notes: up.notes, pub_date: (/* @__PURE__ */ new Date()).toISOString().replace(/\.\d{3}Z$/, "Z"), platforms: { [up.target]: { signature: sig.encoded, url: up.url.replaceAll("{version}", ctx.job.version) } } };
    fs8.writeFileSync(path5.join(outDir, up.manifest), `${JSON.stringify(manifest, null, 2)}
`, { mode: 384 });
    return [up.archive, `${up.archive}.sig`, up.manifest];
  }
  function packTarGz(ctx, state, out) {
    const w = workOf(ctx);
    const fail = (step, r2, resumable = true) => new StageError("signature-mismatch", `tar.gz \u306E\u68B1\u5305\u304C\u5931\u6557\uFF08${step}\uFF09: ${String(r2 && (r2.stderr || r2.message) || "").trim().slice(-300)}`, { step, resumable });
    if (state.layout !== "dir") throw fail("tar-layout", null, false);
    const root = path5.join(w, "tree", state.root);
    const names = fs8.readdirSync(root).sort();
    if (names.length === 0 || names.some((n) => n.startsWith("-"))) throw fail("tar-layout", null, false);
    const tenv = { ...env, COPYFILE_DISABLE: "1" };
    let r = runSync("tar", ["-czf", out, "--uid", "0", "--gid", "0", "--numeric-owner", "-C", root, ...names], { env: tenv, timeout: 9e5 });
    if (!r.ok) throw fail("tar-create", r);
    const check = path5.join(w, "check");
    fs8.rmSync(check, { recursive: true, force: true });
    fs8.mkdirSync(path5.join(check, state.root), { recursive: true, mode: 448 });
    try {
      r = runSync("tar", ["-xzf", out, "-C", path5.join(check, state.root)], { env: tenv, timeout: 9e5 });
      if (!r.ok) throw fail("tar-extract", r);
      checkTree(ctx, check, state);
    } finally {
      fs8.rmSync(check, { recursive: true, force: true });
    }
  }
  return {
    /** 展開の検査（全内容と CRC）。ここでは展開しない。 */
    async validating(ctx) {
      try {
        rootsOf(ctx, await inspectZip(ctx.input.path, { maxBytes: limitOf(ctx.project), layout: layoutOf(ctx) }));
      } catch (e) {
        throw asArchiveError(e);
      }
    },
    async signing(ctx) {
      const plan = planOf2(ctx.project);
      await signTree(ctx);
      return { signing: { method: plan.method, verified: false } };
    },
    /** 署名を確かめ、zip に戻し、戻した zip を展開し直してもう一度確かめる。 */
    async verifying(ctx) {
      const plan = planOf2(ctx.project);
      const w = workOf(ctx);
      const state = readSigned(ctx) ?? await signTree(ctx);
      checkTree(ctx, path5.join(w, "tree"), state);
      const outDir = path5.join(w, "out");
      fs8.rmSync(outDir, { recursive: true, force: true });
      fs8.mkdirSync(outDir, { recursive: true, mode: 448 });
      const { format, name, volumeName } = outputOf(ctx);
      const out = path5.join(outDir, name);
      const up = format === "dmg" ? ctx.project.output?.updater ?? null : null;
      const names = up ? [name, up.archive, `${up.archive}.sig`, up.manifest] : [name];
      if (new Set(names).size !== names.length) throw new StageError("signature-mismatch", "\u914D\u308B\u7269\u306E\u540D\u524D\u304C\u91CD\u306A\u3063\u3066\u3044\u308B", { step: "output-name", resumable: false });
      const evs = ctx.evidence && ctx.evidence.id !== ctx.job.id && Array.isArray(ctx.evidence.artifacts) ? ctx.evidence.artifacts : [];
      if (up && evs.length === names.length && evs.every((a, i) => a.name === names[i])) {
        let same = true;
        for (const a of evs) {
          const src = path5.join(config.dataDir, "work", ctx.evidence.id, "out", a.name);
          let size = -1;
          try {
            size = fs8.statSync(src).size;
          } catch {
          }
          if (size !== a.bytes || await sha256File3(src) !== a.sha256) {
            same = false;
            break;
          }
        }
        if (same) {
          for (const a of evs) {
            fs8.copyFileSync(path5.join(config.dataDir, "work", ctx.evidence.id, "out", a.name), path5.join(outDir, a.name));
            fs8.chmodSync(path5.join(outDir, a.name), 256);
          }
          return { signing: { method: plan.method, verified: true }, artifacts: evs.map((a) => ({ name: a.name, sha256: a.sha256, bytes: a.bytes })) };
        }
      }
      const ev = !up && evs.length ? evs[0] : null;
      if (ev && ev.name === name) {
        const src = path5.join(config.dataDir, "work", ctx.evidence.id, "out", name);
        let size = -1;
        try {
          size = fs8.statSync(src).size;
        } catch {
        }
        if (size === ev.bytes && await sha256File3(src) === ev.sha256) {
          fs8.copyFileSync(src, out);
          fs8.chmodSync(out, 256);
          return { signing: { method: plan.method, verified: true }, artifacts: [{ name, sha256: ev.sha256, bytes: ev.bytes }] };
        }
      }
      if (format === "dmg") {
        packDmg(ctx, state, out, volumeName);
        if (up) {
          fs8.chmodSync(out, 256);
          const arts = [{ name, sha256: await sha256File3(out), bytes: fs8.statSync(out).size }];
          for (const n of packUpdater(ctx, state, outDir, up)) {
            const f = path5.join(outDir, n);
            fs8.chmodSync(f, 256);
            arts.push({ name: n, sha256: await sha256File3(f), bytes: fs8.statSync(f).size });
          }
          return { signing: { method: plan.method, verified: true }, artifacts: arts };
        }
        fs8.chmodSync(out, 256);
        return { signing: { method: plan.method, verified: true }, artifacts: [{ name, sha256: await sha256File3(out), bytes: fs8.statSync(out).size }] };
      }
      if (format === "tar.gz") {
        packTarGz(ctx, state, out);
        fs8.chmodSync(out, 256);
        return { signing: { method: plan.method, verified: true }, artifacts: [{ name, sha256: await sha256File3(out), bytes: fs8.statSync(out).size }] };
      }
      await packApp(path5.join(w, "tree", state.root), out);
      const check = path5.join(w, "check");
      fs8.rmSync(check, { recursive: true, force: true });
      fs8.mkdirSync(check, { recursive: true, mode: 448 });
      try {
        await inspectZip(out, { maxBytes: ZIP_LIMIT, destination: check, layout: state.layout });
        checkTree(ctx, check, state);
      } catch (e) {
        if (e instanceof UsageError) throw new StageError("signature-mismatch", `\u68B1\u5305\u3057\u76F4\u3057\u305F\u7269\u304C\u8AAD\u3081\u306A\u3044: ${e.message}`, { step: "repack", resumable: true });
        throw e;
      } finally {
        fs8.rmSync(check, { recursive: true, force: true });
      }
      fs8.chmodSync(out, 256);
      return { signing: { method: plan.method, verified: true }, artifacts: [{ name, sha256: await sha256File3(out), bytes: fs8.statSync(out).size }] };
    }
  };
}

// service/src/worker.ts
import fs14 from "node:fs";
import net3 from "node:net";

// service/src/app.ts
import fs13 from "node:fs";
import path7 from "node:path";
import { performance } from "node:perf_hooks";

// service/src/core.ts
import crypto8 from "node:crypto";
import fs10 from "node:fs";

// service/src/store.ts
import crypto7 from "node:crypto";
import fs9 from "node:fs";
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
CREATE TABLE IF NOT EXISTS downloads (
  id TEXT PRIMARY KEY, principal TEXT NOT NULL, job_id TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
);
`;
var JSON_COLS = ["blocker", "signing", "artifacts", "distribution"];
var JOB_COLS = ["state", "stage", "resume_stage", "error_code", "error", ...JSON_COLS];
var RUNNING = Object.freeze(["validating", "building", "signing", "verifying", "publishing", "published"]);
var ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function newId(prefix) {
  let s = "";
  for (const b of crypto7.randomBytes(12)) s += ALPHABET[b % 32];
  return `${prefix}_${s}`;
}
function hashToken(token) {
  return crypto7.createHash("sha256").update(token).digest("hex");
}
function acquireWorkerLock(file) {
  const db = new DatabaseSync(file);
  try {
    fs9.chmodSync(file, 384);
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  } catch (e) {
    try {
      db.close();
    } catch {
    }
    if (e && (e.errcode === 5 || /locked|busy/i.test(String(e.message)))) throw Object.assign(new Error("\u307B\u304B\u306E worker \u304C\u540C\u3058\u53F0\u5E33\u3067\u52D5\u3044\u3066\u3044\u308B"), { code: "worker-running" });
    throw e;
  }
  return {
    release() {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      try {
        db.close();
      } catch {
      }
    }
  };
}
function openStore(file, { now = () => /* @__PURE__ */ new Date() } = {}) {
  const db = new DatabaseSync(file);
  fs9.chmodSync(file, 384);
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
  const serving = /* @__PURE__ */ new Set();
  const auditMark = Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM audit").get().n);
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
      const untils = [up.until, dl.until].filter((v) => typeof v === "string").sort();
      return {
        jobs: n(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'queued' OR state IN (${marks})`, ...RUNNING),
        receiving: n("SELECT COUNT(*) AS n FROM uploads WHERE state = 'receiving'"),
        serving: serving.size,
        leases: Number(up.n) + Number(dl.n),
        leaseUntil: untils.length ? untils[untils.length - 1] : null
      };
    },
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
    /** 取得の token を作る。同じジョブ・同じ名前の未使用の物は、先に無効にする（再発行で古い token は使えない）。 */
    createDownload(d) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("UPDATE downloads SET state = 'revoked' WHERE job_id = ? AND name = ? AND state = 'pending'").run(d.job_id, d.name);
        db.prepare("INSERT INTO downloads (id, principal, job_id, name, token_hash, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(d.id, d.principal, d.job_id, d.name, d.token_hash, "pending", iso(), d.expires_at);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    downloadByTokenHash: (h) => plain(db.prepare("SELECT * FROM downloads WHERE token_hash = ?").get(h)),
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
      db.prepare("UPDATE downloads SET state = ? WHERE id = ?").run(state, id);
    },
    downloadsIn: (state) => db.prepare("SELECT * FROM downloads WHERE state = ?").all(state).map(plain),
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
var RE2 = {
  project: /^[a-z0-9][a-z0-9-]{0,63}$/,
  version: /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/,
  sha256: /^[0-9a-f]{64}$/,
  commit: /^[0-9a-f]{40}$/,
  upload: /^upl_[0-9A-Za-z]{6,40}$/,
  job: /^job_[0-9A-Za-z]{6,40}$/,
  // 成果物の名前は台帳の名前との完全一致でだけ使う（path には使わない）。
  artifact: /^[^\/\\\0]{1,200}$/
};
var MODES = ["verify", "publish"];
var no = (error_code, error) => ({ ok: false, error_code, error });
var isObj3 = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var str2 = (v, re) => typeof v === "string" && re.test(v);
var INVALID = () => no("invalid-request", "\u8981\u6C42\u306E\u5F62\u304C\u4E0D\u6B63");
function tlsPin(config) {
  const t = config.upload.tls;
  if (!t) return null;
  const x = new crypto8.X509Certificate(fs10.readFileSync(t.certFile));
  return { cert_pem: x.toString(), cert_sha256: x.fingerprint256.replace(/:/g, "").toLowerCase() };
}
function createCore({ config, store, now = () => /* @__PURE__ */ new Date(), wake = () => {
} }) {
  const projectOf = (id, principal) => resolveProject(config, id, principal);
  const pin = tlsPin(config);
  const pinned = pin ? { tls: pin } : {};
  const can = (principal, p, perm) => Object.hasOwn(p.grants, principal) && p.grants[principal].includes(perm);
  const readAs = isObj3(config.readAs) ? config.readAs : {};
  const reads = (principal, owner) => owner === principal || Object.hasOwn(readAs, principal) && readAs[principal].includes(owner);
  function prepareUpload(principal, a) {
    if (!str2(a.project, RE2.project) || !str2(a.version, RE2.version) || !KINDS.includes(a.kind) || !Number.isSafeInteger(a.bytes) || a.bytes <= 0 || !str2(a.sha256, RE2.sha256)) return INVALID();
    const p = projectOf(a.project, principal);
    if (!p) return no("project-unknown", "\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044\u88FD\u54C1");
    if (!can(principal, p, "upload")) return no("forbidden", "\u3053\u306E\u88FD\u54C1\u3078\u9001\u308B\u6A29\u9650\u304C\u7121\u3044");
    if (!p.kinds.includes(a.kind)) return no("kind-not-allowed", "\u3053\u306E\u88FD\u54C1\u306B\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044\u7A2E\u985E");
    if (!hasHttpsUpload(config)) return no("upload-endpoint-unavailable", "HTTPS \u306E\u53D7\u3051\u6E21\u3057\u5148\u304C\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044");
    if (a.bytes > p.maxBytes) return no("upload-too-large", "\u88FD\u54C1\u306E\u4E0A\u9650\u3092\u8D85\u3048\u308B");
    const token = crypto8.randomBytes(32).toString("base64url");
    const id = newId("upl");
    const expires_at = stamp(new Date(now().getTime() + config.upload.ttlSeconds * 1e3));
    store.createUpload({ id, principal, project: a.project, version: a.version, kind: a.kind, bytes: a.bytes, sha256: a.sha256, token_hash: hashToken(token), expires_at });
    store.audit(principal, "prepare-upload", id, { project: a.project, version: a.version, kind: a.kind, bytes: a.bytes, sha256: a.sha256 });
    return { ok: true, upload_id: id, expires_at, upload: { method: "PUT", url: `${config.upload.publicBase}/u/${token}`, headers: { "Content-Type": "application/octet-stream" }, ...pinned } };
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
    if (!str2(a.project, RE2.project) || !str2(a.version, RE2.version) || !MODES.includes(a.mode) || hasUpload === hasCommit) return INVALID();
    if (hasUpload ? !str2(a.upload_id, RE2.upload) : !str2(a.commit, RE2.commit)) return INVALID();
    const p = projectOf(a.project, principal);
    if (!p) return no("project-unknown", "\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044\u88FD\u54C1");
    if (!can(principal, p, a.mode)) return no("forbidden", `\u3053\u306E\u88FD\u54C1\u306E ${a.mode} \u306E\u6A29\u9650\u304C\u7121\u3044`);
    if (hasCommit) return no("commit-not-allowed", "\u767B\u9332\u6E08\u307F\u306E repo\u30FB\u8A31\u3057\u305F ref \u306B\u7121\u3044 commit");
    const r = resolveUpload(principal, a);
    if (r.error) return r.error;
    const { input } = r;
    if (p.unregistered) input.input_key = `${input.input_key}@${principal}`;
    if (!p.kinds.includes(input.kind)) return no("kind-not-allowed", "\u3053\u306E\u88FD\u54C1\u306B\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044\u7A2E\u985E");
    const existing = store.findJob(a.project, a.version, a.mode, input.input_key);
    if (existing) {
      if (!reads(principal, existing.principal)) return no("forbidden", "\u540C\u3058\u5165\u529B\u306E\u30B8\u30E7\u30D6\u3092\u5225\u306E\u4E3B\u4F53\u304C\u6301\u3063\u3066\u3044\u308B");
      let state = existing.state;
      if (state === "failed" && existing.blocker && existing.blocker.resumable) {
        store.updateJob(existing.id, { state: "queued", resume_stage: existing.blocker.stage, error_code: null, error: null, blocker: null });
        store.audit(principal, "resume", existing.id, { from: existing.blocker.stage });
        state = "queued";
        wake();
      }
      return { ok: true, job_id: existing.id, state, deduplicated: true };
    }
    const conflict = store.jobsOfVersion(a.project, a.version).some((j) => (!p.unregistered || j.principal === principal) && j.input_key !== input.input_key && (j.state !== "failed" || ["publishing", "published"].includes(j.stage)));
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
    if (!str2(a.job_id, RE2.job)) return INVALID();
    const j = store.getJob(a.job_id);
    if (!j || !reads(principal, j.principal)) return no("job-not-found", "\u7121\u3044\u3001\u307E\u305F\u306F\u307B\u304B\u306E\u4E3B\u4F53\u306E\u30B8\u30E7\u30D6");
    const p = projectOf(j.project, j.principal);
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
  function prepareDownload(principal, a) {
    if (!str2(a.job_id, RE2.job) || a.name !== void 0 && !str2(a.name, RE2.artifact)) return INVALID();
    const j = store.getJob(a.job_id);
    if (!j || !reads(principal, j.principal)) return no("job-not-found", "\u7121\u3044\u3001\u307E\u305F\u306F\u307B\u304B\u306E\u4E3B\u4F53\u306E\u30B8\u30E7\u30D6");
    if (j.state !== "succeeded") return no("job-not-succeeded", "\u5B8C\u4E86\uFF08succeeded\uFF09\u3057\u305F\u30B8\u30E7\u30D6\u306E\u6210\u679C\u7269\u3060\u3051\u53D6\u5F97\u3067\u304D\u308B");
    const arts = j.artifacts ?? [];
    if (a.name === void 0 && arts.length !== 1) return no("artifact-not-found", "\u6210\u679C\u7269\u304C 1 \u3064\u3067\u306A\u3044\u6642\u306F name \u3092\u6E21\u3059");
    const art = a.name === void 0 ? arts[0] : arts.find((x) => x.name === a.name);
    if (!art) return no("artifact-not-found", "\u3053\u306E\u30B8\u30E7\u30D6\u306B\u7121\u3044\u6210\u679C\u7269");
    if (!hasHttpsUpload(config)) return no("upload-endpoint-unavailable", "HTTPS \u306E\u53D7\u3051\u6E21\u3057\u5148\u304C\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044");
    const token = crypto8.randomBytes(32).toString("base64url");
    const id = newId("dl");
    const expires_at = stamp(new Date(now().getTime() + config.upload.ttlSeconds * 1e3));
    store.createDownload({ id, principal, job_id: j.id, name: art.name, token_hash: hashToken(token), expires_at });
    store.audit(principal, "prepare-download", id, { job_id: j.id, name: art.name });
    return { ok: true, download_id: id, expires_at, artifact: { name: art.name, sha256: art.sha256, bytes: art.bytes }, download: { method: "GET", url: `${config.upload.publicBase}/d/${token}`, ...pinned } };
  }
  const OPS = { "prepare-upload": prepareUpload, "prepare-download": prepareDownload, submit, status };
  function handle(principal, req) {
    try {
      if (!isObj3(req) || req.v !== 1 || typeof req.op !== "string" || !Object.hasOwn(OPS, req.op) || !isObj3(req.args)) return INVALID();
      if (principal === null || principal === void 0) return no("principal-unknown", "\u5165\u53E3\u306E\u4E3B\u4F53\u304C\u767B\u9332\u3055\u308C\u3066\u3044\u306A\u3044");
      return OPS[req.op](principal, req.args);
    } catch {
      return no("service-unavailable", "\u30B5\u30FC\u30D3\u30B9\u306E\u5185\u90E8\u306E\u8AA4\u308A");
    }
  }
  return { handle };
}

// service/src/receiver.ts
import crypto9 from "node:crypto";
import fs11 from "node:fs";
import http from "node:http";
import https from "node:https";
import path6 from "node:path";
import { Transform as Transform2 } from "node:stream";
import { pipeline as pipeline2 } from "node:stream/promises";
var TOKEN_RE = /^\/u\/([A-Za-z0-9_-]{43})$/;
var DL_RE = /^\/d\/([A-Za-z0-9_-]{43})$/;
var DAY_MS = 24 * 60 * 60 * 1e3;
function sweepUploads({ config, store, now = () => /* @__PURE__ */ new Date() }) {
  const t = stamp(now());
  for (const u of store.uploadsIn("pending")) {
    if (t >= u.expires_at) {
      store.setUploadState(u.id, "expired");
      store.audit(u.principal, "upload-expired", u.id);
    }
  }
  for (const d of store.downloadsIn("pending")) {
    if (t >= d.expires_at && store.expireDownload(d.id)) store.audit(d.principal, "download-expired", d.id);
  }
  const limit = stamp(new Date(now().getTime() - config.retentionDays * DAY_MS));
  for (const u of store.uploadsIn("finalized")) {
    if (u.finalized_at >= limit || store.liveJobsOfUpload(u.id) > 0) continue;
    fs11.rmSync(path6.dirname(u.path), { recursive: true, force: true });
    store.setUploadState(u.id, "deleted");
    store.audit(u.principal, "upload-deleted", u.id);
  }
}
function sha256Fd(file, fd) {
  return new Promise((resolve, reject) => {
    const h = crypto9.createHash("sha256");
    fs11.createReadStream(file, { fd, start: 0, autoClose: false }).on("data", (d) => h.update(d)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });
}
var SOCKET_IDLE_MS = 12e4;
async function startReceiver({ config, store, now = () => /* @__PURE__ */ new Date(), socketIdleMs = SOCKET_IDLE_MS, onActivity = () => {
} }) {
  const incoming = path6.join(config.dataDir, "incoming");
  const kept = path6.join(config.dataDir, "uploads");
  fs11.rmSync(incoming, { recursive: true, force: true });
  fs11.mkdirSync(incoming, { recursive: true, mode: 448 });
  fs11.mkdirSync(kept, { recursive: true, mode: 448 });
  for (const u of store.uploadsIn("receiving")) {
    store.setUploadState(u.id, "rejected");
    store.audit(u.principal, "upload-rejected", u.id, { reason: "interrupted" });
  }
  function sendAll(rs, res) {
    return new Promise((resolve) => {
      let flushed = 0;
      let ended = false;
      let done = false;
      const resume = () => rs.resume();
      const finish = () => {
        if (done) return;
        done = true;
        res.removeListener("close", finish);
        res.removeListener("drain", resume);
        rs.destroy();
        resolve({ flushed, ended });
      };
      if (res.destroyed) return finish();
      res.once("close", finish);
      rs.on("error", finish);
      rs.on("data", (chunk) => {
        const more = res.write(chunk, (e) => {
          if (e) finish();
          else flushed += chunk.length;
        });
        if (!more && !done) {
          rs.pause();
          res.once("drain", resume);
        }
      });
      rs.on(
        "end",
        () => res.end((e) => {
          if (!e) ended = true;
          finish();
        })
      );
    });
  }
  async function serveDownload(req, res, token, send) {
    if (req.method !== "GET") return send(405);
    const dl = store.downloadByTokenHash(hashToken(token));
    if (!dl) return send(404);
    if (dl.state !== "pending") return send(409);
    if (stamp(now()) >= dl.expires_at) {
      if (store.expireDownload(dl.id)) store.audit(dl.principal, "download-expired", dl.id);
      return send(410);
    }
    const job = store.getJob(dl.job_id);
    const art = job && job.state === "succeeded" ? (job.artifacts ?? []).find((a) => a.name === dl.name) : null;
    if (!art) return send(404);
    const file = path6.join(config.dataDir, "work", job.id, "out", path6.basename(art.name));
    let fd;
    try {
      fd = fs11.openSync(file, fs11.constants.O_RDONLY | fs11.constants.O_NOFOLLOW);
    } catch {
      return send(404);
    }
    let handed = false;
    try {
      const st = fs11.fstatSync(fd);
      if (!st.isFile() || st.size !== art.bytes) return send(404);
      if (await sha256Fd(file, fd) !== art.sha256) {
        store.audit(dl.principal, "download-mismatch", dl.id, { job_id: job.id, name: art.name });
        return send(404);
      }
      if (!store.claimDownload(dl.id, stamp(now()))) return send(409);
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": st.size, "X-Content-Sha256": art.sha256, Connection: "close" });
      handed = true;
      const sent = await sendAll(fs11.createReadStream(file, { fd, start: 0 }), res);
      if (st.size === 0 ? sent.ended : sent.flushed === st.size) {
        store.audit(dl.principal, "download-served", dl.id, { job_id: job.id, name: art.name, bytes: st.size });
      } else {
        store.audit(dl.principal, "download-aborted", dl.id, { job_id: job.id, name: art.name });
        res.destroy();
      }
    } finally {
      if (!handed) fs11.closeSync(fd);
    }
  }
  async function handler(req, res) {
    const send = (status) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ ok: status === 201 }) + "\n");
    };
    const d = DL_RE.exec(req.url || "");
    if (d) return serveDownload(req, res, d[1], send);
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
    const part = path6.join(incoming, `${up.id}.part`);
    const reject = (status, reason) => {
      fs11.rmSync(part, { force: true });
      store.setUploadState(up.id, "rejected");
      store.audit(up.principal, "upload-rejected", up.id, { reason });
      res.on("finish", () => req.destroy());
      send(status);
    };
    const declared = req.headers["content-length"];
    if (declared !== void 0 && Number(declared) !== up.bytes) return reject(Number(declared) > up.bytes ? 413 : 400, "size");
    const hash = crypto9.createHash("sha256");
    let count = 0;
    const meter = new Transform2({
      transform(chunk, _enc, cb) {
        count += chunk.length;
        if (count > up.bytes) return cb(Object.assign(new Error("too large"), { tooLarge: true }));
        hash.update(chunk);
        cb(null, chunk);
      }
    });
    try {
      await pipeline2(req, meter, fs11.createWriteStream(part, { flags: "wx", mode: 384 }));
    } catch (e) {
      return reject(e && e.tooLarge ? 413 : 400, e && e.tooLarge ? "size" : "aborted");
    }
    if (count !== up.bytes) return reject(400, "size");
    if (hash.digest("hex") !== up.sha256) return reject(422, "sha256");
    const dir = path6.join(kept, up.id);
    fs11.mkdirSync(dir, { mode: 448 });
    const dest = path6.join(dir, "input");
    fs11.renameSync(part, dest);
    fs11.chmodSync(dest, 256);
    store.finalizeUpload(up.id, dest);
    store.audit(up.principal, "upload-finalized", up.id, { bytes: count });
    send(201);
  }
  let inflight = 0;
  let closed = false;
  const listener = (req, res) => {
    inflight++;
    onActivity();
    let waiting = 2;
    const release = () => {
      if (--waiting === 0) {
        inflight--;
        onActivity();
      }
    };
    res.once("close", release);
    handler(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { Connection: "close" });
        res.end();
      }
    }).finally(release);
  };
  const tls = config.upload.tls;
  const server = tls ? https.createServer({ cert: fs11.readFileSync(tls.certFile), key: fs11.readFileSync(tls.keyFile) }, listener) : http.createServer(listener);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.upload.port, config.upload.host, resolve);
  });
  server.setTimeout(socketIdleMs);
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
    /**
     * worker の生存の理由（docs/on-demand-signing.md 3 章）。
     * inflight: 受信・送信の途中の HTTP の要求の数。
     * leaseUntil: pending で期限前の upload・download のうち、最も遅い expires_at。無ければ null。
     * 期限を過ぎた物は sweep を待たずに数えない。token・URL は載せない。
     */
    activity() {
      if (closed) return { inflight: 0, leaseUntil: null };
      const t = stamp(now());
      let leaseUntil = null;
      for (const r of [...store.uploadsIn("pending"), ...store.downloadsIn("pending")]) {
        if (r.expires_at > t && (leaseUntil === null || r.expires_at > leaseUntil)) leaseUntil = r.expires_at;
      }
      return { inflight, leaseUntil };
    },
    close() {
      closed = true;
      clearInterval(timer);
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}

// service/src/server.ts
import fs12 from "node:fs";
import net2 from "node:net";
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
  const invalid2 = () => reply({ ok: false, error_code: "invalid-request", error: "\u8981\u6C42\u306E\u5F62\u304C\u4E0D\u6B63" });
  conn.setTimeout(TIMEOUT_MS, () => conn.destroy());
  conn.on("error", () => {
  });
  conn.on("data", (c) => {
    if (done) return;
    size += c.length;
    if (size > MAX_REQUEST) return invalid2();
    chunks.push(c);
    const all = Buffer.concat(chunks);
    const nl = all.indexOf(10);
    if (nl < 0) return;
    let req;
    try {
      req = JSON.parse(all.subarray(0, nl).toString("utf8"));
    } catch {
      return invalid2();
    }
    reply(handle(principal, req));
  });
}
function checkActivation(sockets, activation) {
  const want = new Set(sockets.map((s) => s.path));
  for (const p of activation.keys()) if (!want.has(p)) throw new Error("\u8D77\u52D5\u5143\u304C\u6E21\u3057\u305F socket \u306B\u3001\u767B\u9332\u306E\u7121\u3044\u7269\u304C\u3042\u308B");
  for (const s of sockets) {
    if (typeof s.principal !== "string") throw new Error("\u8981\u6C42\u6642\u8D77\u52D5\u3067\u306F\u3001\u4E3B\u4F53\u306E\u7121\u3044 socket \u3092\u53D7\u3051\u306A\u3044");
    if (!activation.has(s.path)) throw new Error("\u767B\u9332\u3057\u305F socket \u304C\u3001\u8D77\u52D5\u5143\u304B\u3089\u6E21\u3055\u308C\u3066\u3044\u306A\u3044");
    if (!fs12.fstatSync(activation.get(s.path)).isSocket()) throw new Error("\u8D77\u52D5\u5143\u304C\u6E21\u3057\u305F\u7269\u304C socket \u3067\u306A\u3044");
    const st = fs12.lstatSync(s.path);
    if (!st.isSocket()) throw new Error("socket \u306E\u5834\u6240\u306B\u5225\u306E\u7269\u304C\u3042\u308B");
    if ((st.mode & 511) !== s.mode) throw new Error("socket \u306E mode \u304C\u767B\u9332\u3068\u9055\u3046");
  }
}
async function listenSockets(sockets, handle, { activation = null, onActivity = () => {
} } = {}) {
  if (activation) checkActivation(sockets, activation);
  const servers = [];
  const held = /* @__PURE__ */ new Map();
  let inflight = 0;
  try {
    for (const s of sockets) {
      if (!activation) {
        try {
          if (!fs12.lstatSync(s.path).isSocket()) throw new Error("socket \u306E\u5834\u6240\u306B\u5225\u306E\u7269\u304C\u3042\u308B");
          fs12.unlinkSync(s.path);
        } catch (e) {
          if (!e || e.code !== "ENOENT") throw e;
        }
      }
      const server = net2.createServer((c) => {
        inflight++;
        onActivity();
        c.once("close", () => {
          inflight--;
          onActivity();
        });
        serve(c, s.principal, handle);
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        if (activation) server.listen({ fd: activation.get(s.path) }, resolve);
        else server.listen(s.path, resolve);
      });
      servers.push(server);
      if (activation) held.set(activation.get(s.path), server);
      if (!activation) fs12.chmodSync(s.path, s.mode);
    }
  } catch (e) {
    if (activation && e && typeof e === "object") e.held = held;
    else for (const sv of servers) sv.close();
    throw e;
  }
  return {
    held,
    activity: () => ({ inflight }),
    close: () => Promise.all(servers.map((sv) => new Promise((r) => sv.close(() => r()))))
  };
}

// service/src/app.ts
function isBusy(a) {
  return a.busy === true || a.requests > 0 || a.inflight > 0 || a.leaseUntil !== null;
}
async function start(config, { executors = {}, now = () => /* @__PURE__ */ new Date(), activation = null, idle = null, stopGraceMs = 0 } = {}) {
  fs13.mkdirSync(config.dataDir, { recursive: true, mode: 448 });
  const lock = acquireWorkerLock(path7.join(config.dataDir, "worker.lock"));
  let store = null;
  let runner = null;
  let receiver = null;
  let sockets = null;
  let quietSince = performance.now();
  const touch = () => {
    quietSince = performance.now();
  };
  try {
    store = openStore(path7.join(config.dataDir, "ledger.sqlite"), { now });
    runner = createRunner({ config, store, executors });
    const core = createCore({ config, store, now, wake: () => runner.wake() });
    receiver = await startReceiver({ config, store, now, onActivity: touch });
    sockets = await listenSockets(config.sockets, (principal, req) => core.handle(principal, req), { activation, onActivity: touch });
    runner.recover();
    runner.wake();
    const transfer = () => {
      if (typeof receiver.activity === "function") {
        const t = receiver.activity();
        if (!t || !Number.isSafeInteger(t.inflight) || t.inflight < 0 || !(t.leaseUntil === null || typeof t.leaseUntil === "string")) throw new Error("receiver.activity() \u306E\u5F62\u304C\u4E0D\u6B63");
        return { inflight: t.inflight, leaseUntil: t.leaseUntil };
      }
      const s = store.activity(stamp(now()));
      return { inflight: s.receiving + s.serving, leaseUntil: s.leaseUntil };
    };
    const activity = () => ({ busy: runner.activity().busy, requests: sockets.activity().inflight, ...transfer() });
    let closed = false;
    let tick = null;
    if (idle) {
      const everyMs = Math.max(20, Math.min(1e3, Math.floor(idle.graceMs / 4)));
      let sawBusy = false;
      tick = setInterval(() => {
        if (closed) return;
        let a;
        try {
          a = activity();
        } catch {
          return touch();
        }
        if (isBusy(a)) {
          sawBusy = true;
          return touch();
        }
        if (sawBusy) {
          sawBusy = false;
          return touch();
        }
        if (performance.now() - quietSince < idle.graceMs + everyMs) return;
        clearInterval(tick);
        tick = null;
        idle.onIdle(a);
      }, everyMs);
    }
    return {
      core,
      runner,
      store,
      activity,
      uploadPort: receiver.port,
      async close() {
        if (closed) return;
        closed = true;
        if (tick) clearInterval(tick);
        await Promise.all([sockets.close(), receiver.close()]);
        runner.stop();
        if (stopGraceMs > 0) {
          let timer;
          await Promise.race([runner.idle(), new Promise((r) => timer = setTimeout(r, stopGraceMs))]);
          clearTimeout(timer);
        }
        store.close();
        lock.release();
      }
    };
  } catch (e) {
    try {
      if (sockets && activation && e && typeof e === "object") e.held = sockets.held;
      else if (sockets) await sockets.close();
      if (receiver) await receiver.close();
      if (runner) runner.stop();
      if (store) store.close();
    } catch {
    }
    lock.release();
    throw e;
  }
}

// service/src/worker.ts
var FDS_ENV = "RELEASE_SERVICE_LISTEN_FDS";
var GRACE_ENV = "RELEASE_SERVICE_IDLE_GRACE_MS";
var STOP_GRACE_MS = 5e3;
var REFUSE_QUIET_MS = 300;
var REFUSE_MAX_MS = 3e3;
var REFUSE_FLUSH_MS = 250;
var REFUSAL = JSON.stringify({ ok: false, error_code: "service-unavailable", error: "\u7F72\u540D worker \u3092\u8D77\u52D5\u3067\u304D\u306A\u3044" }) + "\n";
function parseActivation(value) {
  if (value === void 0 || value === "") return null;
  const map = /* @__PURE__ */ new Map();
  const seen = /* @__PURE__ */ new Set();
  for (const line of String(value).split("\n")) {
    const m = /^(\d{1,5}):(\/.+)$/.exec(line);
    const fd = m ? Number(m[1]) : -1;
    if (!m || fd < 3 || seen.has(fd) || map.has(m[2])) throw new Error("\u8D77\u52D5\u5143\u304C\u6E21\u3057\u305F socket \u306E\u4E00\u89A7\u304C\u4E0D\u6B63");
    seen.add(fd);
    map.set(m[2], fd);
  }
  return map;
}
function refusableFds(value) {
  const fds = /* @__PURE__ */ new Set();
  if (value === void 0 || value === "") return fds;
  for (const line of String(value).split("\n")) {
    const m = /^(\d{1,5}):/.exec(line);
    const fd = m ? Number(m[1]) : -1;
    if (fd < 3) continue;
    try {
      if (fs14.fstatSync(fd).isSocket()) fds.add(fd);
    } catch {
    }
  }
  return fds;
}
function parseGrace(value, activation) {
  const given = !(value === void 0 || value === "");
  if (!activation) {
    if (given) throw new Error(`${GRACE_ENV} \u306F\u8981\u6C42\u6642\u8D77\u52D5\u306E\u6642\u3060\u3051\u6307\u5B9A\u3067\u304D\u308B`);
    return null;
  }
  if (!given) return activation.idleGraceSeconds * 1e3;
  const n = /^\d{1,7}$/.test(value) ? Number(value) : NaN;
  if (!(n >= 100 && n <= 36e5)) throw new Error(`${GRACE_ENV} \u304C\u4E0D\u6B63`);
  return n;
}
function ownVersion() {
  try {
    const v = JSON.parse(fs14.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
    return typeof v === "string" && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(v) ? v : "\u4E0D\u660E";
  } catch {
    return "\u4E0D\u660E";
  }
}
function refuse(fds, held = /* @__PURE__ */ new Map()) {
  return new Promise((resolve) => {
    const servers = [];
    let open = 0;
    let over = false;
    let quiet = null;
    const finish = () => {
      if (over) return;
      over = true;
      clearTimeout(quiet);
      clearTimeout(cap);
      let left = servers.length;
      if (left === 0) return resolve();
      for (const sv of servers) sv.close(() => --left === 0 ? resolve() : void 0);
    };
    const arm = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => open === 0 ? finish() : arm(), REFUSE_QUIET_MS);
    };
    const conns = /* @__PURE__ */ new Map();
    const cap = setTimeout(() => {
      for (const say of conns.values()) say();
      setTimeout(() => {
        for (const c of conns.keys()) c.destroy();
        finish();
      }, REFUSE_FLUSH_MS);
    }, REFUSE_MAX_MS);
    const onConn = (c) => {
      open++;
      arm();
      let sent = false;
      const say = () => {
        if (sent) return;
        sent = true;
        c.end(REFUSAL);
      };
      conns.set(c, say);
      c.setTimeout(1e3, say);
      c.on("data", say);
      c.on("error", () => {
      });
      c.on("close", () => {
        open--;
        conns.delete(c);
      });
    };
    for (const fd of /* @__PURE__ */ new Set([...fds, ...held.keys()])) {
      let sv = held.get(fd);
      if (sv) {
        sv.removeAllListeners("connection");
        sv.on("connection", onConn);
        sv.on("error", () => {
        });
        servers.push(sv);
        continue;
      }
      sv = net3.createServer(onConn);
      sv.on("error", () => {
      });
      try {
        sv.listen({ fd });
        servers.push(sv);
      } catch {
      }
    }
    arm();
  });
}
async function runWorker({ env = process.env, executors = () => ({}) } = {}) {
  process.umask(63);
  const log = (s) => process.stderr.write(`release-service: ${redactLine(s)}
`);
  log(`\u7248 ${ownVersion()}`);
  try {
    const activation = parseActivation(env[FDS_ENV]);
    const config = loadConfig(env.RELEASE_SERVICE_CONFIG ?? "");
    if (config.activation && !activation) throw new Error("\u7BA1\u7406\u8A2D\u5B9A\u306F\u8981\u6C42\u6642\u8D77\u52D5\u3060\u304C\u3001\u8D77\u52D5\u5143\u304B\u3089 socket \u3092\u53D7\u3051\u53D6\u3063\u3066\u3044\u306A\u3044");
    if (!config.activation && activation) throw new Error("\u8D77\u52D5\u5143\u304B\u3089 socket \u3092\u53D7\u3051\u53D6\u3063\u305F\u304C\u3001\u7BA1\u7406\u8A2D\u5B9A\u306B activation \u304C\u7121\u3044");
    const graceMs = parseGrace(env[GRACE_ENV], config.activation);
    let svc = null;
    let closing = false;
    const shutdown = (why) => {
      if (closing || !svc) return;
      closing = true;
      log(`\u6B62\u3081\u308B\uFF08${why}\uFF09`);
      svc.close().then(
        () => process.exit(0),
        (e) => {
          log(`\u5F8C\u59CB\u672B\u306B\u5931\u6557\u3057\u305F\uFF08${e && e.message}\uFF09`);
          process.exit(1);
        }
      );
    };
    svc = await start(config, { executors: executors(config), activation, stopGraceMs: STOP_GRACE_MS, idle: graceMs === null ? null : { graceMs, onIdle: () => shutdown("idle") } });
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
    log(activation ? "\u8D77\u52D5\u3057\u305F\uFF08\u8981\u6C42\u6642\u8D77\u52D5\uFF09" : "\u8D77\u52D5\u3057\u305F");
  } catch (e) {
    log(e && e.message);
    if (!(e && e.code === "worker-running")) {
      const held = e && e.held instanceof Map ? e.held : /* @__PURE__ */ new Map();
      const fds = refusableFds(env[FDS_ENV]);
      if (fds.size > 0 || held.size > 0) await refuse(fds, held);
    }
    process.exit(4);
  }
}

// service/src/main.ts
await runWorker({
  executors: (config) => {
    const locate = (ctx, name) => path8.join(config.dataDir, "work", ctx.job.id, "out", path8.basename(name));
    return { ...createExecutors({ config }), ...createPublishers({ backend: createGhBackend(), locate }) };
  }
});
