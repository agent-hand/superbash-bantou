// 常駐サービスの管理設定（repo の外に置く JSON）。製品の登録・主体の権限・受け渡し口・socket を決める。
// 製品の違いは、ここの登録値だけで表す（code に製品名の分岐を書かない）。

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const KINDS = Object.freeze(['app-archive', 'cli-archive', 'source-archive']);
export const PERMS = Object.freeze(['upload', 'verify', 'publish']);
export const METHODS = Object.freeze(['adhoc', 'self-signed', 'developer-id']);
export const FORMATS = Object.freeze(['zip', 'dmg', 'tar.gz']);

const OUTPUT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const VOLUME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,26}$/;
const APP_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\.app$/;
const TARGET_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const URL_RE = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~\/+-]*$/;

const SHA1_RE = /^[0-9A-Fa-f]{40}$/;
const SHA256_RE = /^[0-9A-Fa-f]{64}$/;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PRINCIPAL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export class ConfigError extends Error {}

function bad(message) {
  throw new ConfigError(`管理設定が不正: ${message}`);
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function absPath(v, name) {
  if (typeof v !== 'string' || !path.isAbsolute(v)) bad(`${name} は絶対 path`);
  return v;
}
function posInt(v, name) {
  if (!Number.isSafeInteger(v) || v <= 0) bad(`${name} は正の整数`);
  return v;
}

function normalizeProject(id, p) {
  if (!ID_RE.test(id)) bad(`製品の ID ${JSON.stringify(id)}`);
  if (!isObj(p)) bad(`projects.${id}`);
  if (!Array.isArray(p.kinds) || p.kinds.length === 0 || p.kinds.some((k) => !KINDS.includes(k))) bad(`projects.${id}.kinds`);
  if (!isObj(p.signing) || !METHODS.includes(p.signing.method)) bad(`projects.${id}.signing.method は ${METHODS.join('・')} のどれか`);
  if (p.signing.runtime !== undefined && typeof p.signing.runtime !== 'boolean') bad(`projects.${id}.signing.runtime は真偽値`);
  // 鍵を使う方式の identity は、証明書の指紋で決める（SHA-1 で選び、署名した物の leaf を SHA-256 で照合する）。
  const signing = { ...p.signing };
  for (const [key, re] of [['certSha1', SHA1_RE], ['certSha256', SHA256_RE]]) {
    if (signing[key] === undefined) continue;
    if (typeof signing[key] !== 'string' || !re.test(signing[key])) bad(`projects.${id}.signing.${key} は hex の指紋`);
    signing[key] = key === 'certSha1' ? signing[key].toUpperCase() : signing[key].toLowerCase();
  }
  const grants = {};
  for (const [who, perms] of Object.entries(isObj(p.grants) ? p.grants : {})) {
    if (!PRINCIPAL_RE.test(who)) bad(`projects.${id}.grants の主体 ${JSON.stringify(who)}`);
    if (!Array.isArray(perms) || perms.some((x) => !PERMS.includes(x))) bad(`projects.${id}.grants.${who}`);
    grants[who] = [...new Set(perms)];
  }
  // 配る物の形（既定は zip）。dmg は app だけ。名前の {version} は版に置き換える。
  const o = isObj(p.output) ? p.output : {};
  const format = o.format ?? 'zip';
  if (!FORMATS.includes(format)) bad(`projects.${id}.output.format は ${FORMATS.join('・')} のどれか`);
  if (format === 'dmg' && p.kinds.some((k) => k !== 'app-archive')) bad(`projects.${id}.output.format: dmg は app-archive だけ`);
  if (format === 'tar.gz' && p.kinds.some((k) => k !== 'cli-archive')) bad(`projects.${id}.output.format: tar.gz は cli-archive だけ`);
  if (o.name !== undefined && (typeof o.name !== 'string' || !OUTPUT_NAME_RE.test(o.name.replaceAll('{version}', '0')) || o.name.includes('..') || !o.name.endsWith(`.${format}`))) bad(`projects.${id}.output.name`);
  if (o.volumeName !== undefined && (typeof o.volumeName !== 'string' || !VOLUME_RE.test(o.volumeName))) bad(`projects.${id}.output.volumeName`);
  // 複数の app を 1 つの dmg に入れる製品（先頭が主 app）と、Tauri updater の更新アセット。どちらも dmg だけ。
  let apps = null;
  if (o.apps !== undefined) {
    if (format !== 'dmg' || !Array.isArray(o.apps) || o.apps.length < 2 || o.apps.length > 8 || o.apps.some((a) => typeof a !== 'string' || !APP_RE.test(a)) || new Set(o.apps.map((a) => a.toLowerCase())).size !== o.apps.length) bad(`projects.${id}.output.apps`);
    apps = [...o.apps];
  }
  let updater = null;
  if (o.updater !== undefined) {
    const u = o.updater;
    const at = `projects.${id}.output.updater`;
    if (format !== 'dmg' || !isObj(u)) bad(at);
    if (typeof u.archive !== 'string' || !OUTPUT_NAME_RE.test(u.archive) || u.archive.includes('..') || !u.archive.endsWith('.app.tar.gz')) bad(`${at}.archive`);
    if (typeof u.manifest !== 'string' || !OUTPUT_NAME_RE.test(u.manifest) || u.manifest.includes('..') || !u.manifest.endsWith('.json')) bad(`${at}.manifest`);
    if (typeof u.target !== 'string' || !TARGET_RE.test(u.target)) bad(`${at}.target`);
    if (typeof u.url !== 'string' || !URL_RE.test(u.url.replaceAll('{version}', '0'))) bad(`${at}.url`);
    // url は配る archive の名前で終わる（latest.json が、置いていない名前を指さないように）。
    if (!new URL(u.url.replaceAll('{version}', '0')).pathname.endsWith(`/${u.archive}`)) bad(`${at}.url は archive の名前で終わる`);
    if (typeof u.publicKey !== 'string' || !/^[A-Za-z0-9+/=]{40,400}$/.test(u.publicKey)) bad(`${at}.publicKey`);
    if (u.notes !== undefined && (typeof u.notes !== 'string' || u.notes.length > 2000)) bad(`${at}.notes`);
    // 鍵と password は file の場所だけを登録する（値は設定に書かない）。
    updater = { archive: u.archive, manifest: u.manifest, target: u.target, url: u.url, publicKey: u.publicKey, notes: u.notes ?? '', keyFile: absPath(u.keyFile, `${at}.keyFile`), passwordFile: u.passwordFile === undefined ? null : absPath(u.passwordFile, `${at}.passwordFile`) };
  }
  const d = isObj(p.distribution) ? p.distribution : {};
  const visibility = d.visibility ?? 'private';
  if (visibility !== 'public' && visibility !== 'private') bad(`projects.${id}.distribution.visibility`);
  const returnUrls = d.returnUrls === true;
  if (returnUrls && visibility !== 'public') bad(`projects.${id}.distribution: 非公開の製品は URL を返せない`);
  return {
    kinds: [...p.kinds],
    maxBytes: posInt(p.maxBytes, `projects.${id}.maxBytes`),
    arch: Array.isArray(p.arch) ? [...p.arch] : null,
    signing,
    output: { format, name: o.name ?? null, volumeName: o.volumeName ?? null, ...(apps ? { apps } : {}), ...(updater ? { updater } : {}) },
    grants,
    distribution: { ...d, channel: typeof d.channel === 'string' ? d.channel : 'verification', visibility, returnUrls },
  };
}

/** 署名専用の keychain（file 型）の置き場。管理設定にだけ書く（要求・入口の引数からは受けない）。 */
/**
 * 未登録の製品に使う、主体ごとの固定の署名ポリシー。方式・identity はここだけで決まり、要求の引数では変えられない。
 * 権限は upload・verify だけ（publish は無い。署名済みの物を呼び出し元へ返し、配布は呼び出し元が行う）。
 */
function normalizePolicy(who, p) {
  if (!PRINCIPAL_RE.test(who)) bad(`policies の主体 ${JSON.stringify(who)}`);
  if (!isObj(p)) bad(`policies.${who}`);
  for (const k of ['grants', 'distribution']) if (p[k] !== undefined) bad(`policies.${who}.${k} は書けない（未登録の製品は upload・verify だけで、配布しない）`);
  if (isObj(p.output) && p.output.updater !== undefined) bad(`policies.${who}.output.updater は書けない`);
  const n = normalizeProject('policy', { kinds: p.kinds, maxBytes: p.maxBytes, arch: p.arch, signing: p.signing, output: p.output });
  return { ...n, grants: { [who]: ['upload', 'verify'] }, unregistered: true };
}

/** 製品の登録を解く。登録済みはその登録（権限は grants）。未登録は、その主体の固定ポリシー（無ければ null）。 */
export function resolveProject(config, id, principal) {
  if (Object.hasOwn(config.projects, id)) return config.projects[id];
  if (typeof principal !== 'string' || !isObj(config.policies) || !Object.hasOwn(config.policies, principal)) return null;
  return config.policies[principal];
}

function normalizeSigning(s) {
  if (s === undefined || s === null) return null;
  if (!isObj(s)) bad('signing');
  return {
    keychain: absPath(s.keychain, 'signing.keychain'),
    secretFile: absPath(s.secretFile, 'signing.secretFile'),
    helper: absPath(s.helper, 'signing.helper'),
    home: absPath(s.home, 'signing.home'),
  };
}

/** ジョブの参照の引き継ぎ。{ 読む主体: [読まれる主体, ...] }。参照（status・prepare-download・同じ入力の出し直し）だけに効き、権限（grants）と固定ポリシーには効かない。 */
function normalizeReadAs(r) {
  if (r === undefined || r === null) return {};
  if (!isObj(r)) bad('readAs');
  const out = {};
  for (const [who, list] of Object.entries(r)) {
    if (!PRINCIPAL_RE.test(who)) bad(`readAs の主体 ${JSON.stringify(who)}`);
    if (!Array.isArray(list) || list.length === 0 || list.some((x) => typeof x !== 'string' || !PRINCIPAL_RE.test(x) || x === who)) bad(`readAs.${who}`);
    if (new Set(list).size !== list.length) bad(`readAs.${who} が重なっている`);
    out[who] = [...list];
  }
  return out;
}

/** 要求時起動（省ける）。無ければ null（自分で socket を作って待ち受け、終わらない）。 */
function normalizeActivation(a) {
  if (a === undefined || a === null) return null;
  if (!isObj(a)) bad('activation');
  for (const k of Object.keys(a)) if (k !== 'mode' && k !== 'idleGraceSeconds') bad(`activation.${k} は書けない`);
  if (a.mode !== 'launchd') bad('activation.mode は launchd');
  const idleGraceSeconds = posInt(a.idleGraceSeconds, 'activation.idleGraceSeconds');
  if (idleGraceSeconds > 86400) bad('activation.idleGraceSeconds は 86400 以下');
  return { mode: 'launchd', idleGraceSeconds };
}

/**
 * 受け渡し口の待ち受け先。全 interface を指す値は受けない（docs/on-demand-signing.md 5 章）。
 * 数字だけの省略形（0・0.0・0x0 など）は resolver が 0.0.0.0 と読む事があるので、これも受けない。
 */
function listenHost(v) {
  if (typeof v !== 'string') return '127.0.0.1';
  const why = 'upload.listen.host は住所 1 つ（全 interface・空文字・数字だけの省略形・英数字と . : % - _ 以外の字は書けない）';
  if (v === '' || v !== v.trim()) bad(why);
  // 全角の数字などは resolver が ASCII に直して 0.0.0.0 と読む事があるので、書ける字を限る。
  if (!/^[A-Za-z0-9._:%-]+$/.test(v)) bad(why);
  const kind = net.isIP(v);
  // : と % は IPv6 の address（と zone）にだけ書ける。'::%' のような IP でない値は resolver が :: と読む事がある。
  if (kind !== 6 && /[:%]/.test(v)) bad(why);
  if (kind === 4 && v === '0.0.0.0') bad(why);
  if (kind === 6) {
    let h = '';
    try {
      h = new URL(`http://[${v.split('%')[0]}]`).hostname;
    } catch {
      bad(why);
    }
    if (h === '[::]' || h === '[::ffff:0:0]') bad(why);
  }
  if (kind === 0 && (/^[0-9.]+$/.test(v) || /^0x/i.test(v))) bad(why);
  return v;
}

export function normalizeConfig(raw) {
  if (!isObj(raw)) bad('object でない');
  const dataDir = absPath(raw.dataDir, 'dataDir');
  if (!Array.isArray(raw.sockets) || raw.sockets.length === 0) bad('sockets が無い');
  const sockets = raw.sockets.map((s, i) => {
    if (!isObj(s)) bad(`sockets[${i}]`);
    const principal = s.principal ?? null;
    if (principal !== null && (typeof principal !== 'string' || !PRINCIPAL_RE.test(principal))) bad(`sockets[${i}].principal`);
    const mode = s.mode === undefined ? 0o600 : Number.parseInt(String(s.mode), 8);
    if (!(mode >= 0 && mode <= 0o777)) bad(`sockets[${i}].mode`);
    return { path: absPath(s.path, `sockets[${i}].path`), principal, mode };
  });
  if (new Set(sockets.map((s) => s.path)).size !== sockets.length) bad('sockets の path が重なっている');
  const activation = normalizeActivation(raw.activation);
  // 要求時起動では、主体を socket の path の一致だけで決める。主体の無い socket は通さない。
  if (activation && sockets.some((s) => s.principal === null)) bad('activation の時は sockets[].principal が要る');
  const u = isObj(raw.upload) ? raw.upload : {};
  const listen = isObj(u.listen) ? u.listen : {};
  const upload = {
    host: listenHost(listen.host),
    port: Number.isSafeInteger(listen.port) && listen.port >= 0 ? listen.port : 0,
    publicBase: typeof u.publicBase === 'string' ? u.publicBase.replace(/\/+$/, '') : null,
    tls: isObj(u.tls) ? { certFile: absPath(u.tls.certFile, 'upload.tls.certFile'), keyFile: absPath(u.tls.keyFile, 'upload.tls.keyFile') } : null,
    ttlSeconds: posInt(u.ttlSeconds ?? 1800, 'upload.ttlSeconds'),
  };
  const projects = {};
  for (const [id, p] of Object.entries(isObj(raw.projects) ? raw.projects : {})) projects[id] = normalizeProject(id, p);
  return { dataDir, sockets, upload, retentionDays: posInt(raw.retentionDays ?? 30, 'retentionDays'), signing: normalizeSigning(raw.signing), readAs: normalizeReadAs(raw.readAs), activation, projects, policies: Object.fromEntries(Object.entries(isObj(raw.policies) ? raw.policies : {}).map(([who, p]) => [who, normalizePolicy(who, p)])) };
}

/** 管理設定を読む。ほかの user が書ける file は読まない。 */
export function loadConfig(file) {
  absPath(file, '管理設定の場所');
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    bad('file が無い');
  }
  if (st.mode & 0o022) bad('ほかの user が書ける file');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    bad('JSON でない');
  }
  const config = normalizeConfig(raw);
  if (config.signing) checkHelper(config.signing.helper);
  return config;
}

/**
 * 解錠の helper は、root の持ち物で、symlink でなく、ほかの user が書けない事（置いてある dir から / までの祖先も同じ。途中の dir を差し替えられないように）。
 * setup の入口と同じ条件を、サービスが設定を読む時にも見る。
 */
export function checkHelper(helper) {
  if (!path.isAbsolute(helper) || helper.endsWith('/') || path.normalize(helper) !== helper) bad('signing.helper は正規の絶対 path');
  const targets = [[helper, false]];
  for (let d = path.dirname(helper); ; d = path.dirname(d)) {
    targets.push([d, true]);
    if (d === path.dirname(d)) break;
  }
  for (const [f, dir] of targets) {
    let st;
    try {
      st = fs.lstatSync(f);
    } catch {
      bad('signing.helper が無い');
    }
    if (st.isSymbolicLink() || (dir ? !st.isDirectory() : !st.isFile()) || st.uid !== 0 || (st.mode & 0o022) !== 0) bad('signing.helper が root の持ち物でないか、ほかの user が書ける');
  }
}

/** 受け渡し先が HTTPS で登録されているか。 */
export function hasHttpsUpload(config) {
  try {
    return new URL(config.upload.publicBase).protocol === 'https:';
  } catch {
    return false;
  }
}
