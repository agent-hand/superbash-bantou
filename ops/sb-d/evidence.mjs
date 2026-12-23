#!/usr/bin/env node
// 証跡の整形（node 標準 module だけ）。
//   evidence.mjs append --file <records.jsonl>            stdin の JSON 1 件を検査・伏せて追記
//   evidence.mjs render --file <records.jsonl> [--public] [--out <md>]
//   evidence.mjs check  --file <records.jsonl> [--checklist <checklist.json>]
// 記録 1 件: {step, host, startedAt, endedAt, command, exitCode, jobId, product, version, inputSha256,
//             outputs:[{name,sha256,bytes}], verify:{verify-artifact.sh の JSON}, note, status?}
//   status は 'fail' か 'skip' だけ書ける（合格は exitCode / verify の実測からだけ導く。未実施を合格と書けない）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const R = '<redacted>';
const LABEL = { pass: '合格', fail: '不合格', skip: '未実施', missing: '欠け' };

// ---------- 伏せ規則（それぞれ単体で試験する） ----------

/** Authorization 等の header 値と Bearer の値。 */
export function redactHeaders(s) {
  return String(s)
    .replace(/\b((?:Proxy-)?Authorization|Cookie|Set-Cookie|X-Api-Key|Mcp-Session-Id|X-[A-Za-z-]*(?:Token|Key|Secret|Auth)[A-Za-z-]*)["']?\s*[:=]\s*[^\r\n]*/gi, `$1: ${R}`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, `Bearer ${R}`);
}

/** 環境変数らしい NAME=値（大文字の名前）の値。 */
export function redactEnv(s) {
  return String(s).replace(/(^|[\s;&(])([A-Z][A-Z0-9_]{2,})=("[^"]*"|'[^']*'|[^\s;&)]*)/g, (_m, pre, name) => `${pre}${name}=${R}`);
}

/** home 配下などの秘密 path（.tauri・.ssh・.gnupg・.aws・.netrc・Keychains・keychain/p12 file）。 */
export function redactSecretPaths(s) {
  return String(s).replace(
    /[^\s"'`]*\/\.(?:tauri|ssh|gnupg|aws|netrc)(?:\/[^\s"'`]*)?|[^\s"'`]*Library\/Keychains[^\s"'`]*|[^\s"'`]*\.(?:keychain-db|keychain|p12|pfx)(?![\w])/g,
    '<secret-path>',
  );
}

/** URL の query・fragment・userinfo。public では URL 全体を伏せる。 */
export function redactUrls(s, opts = {}) {
  return String(s).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]]+/gi, (u) => {
    if (opts.public) return '<url>';
    try {
      const x = new URL(u);
      return `${x.protocol}//${x.host}${x.pathname}${x.search || x.hash ? '?<redacted>' : ''}`;
    } catch { return '<url>'; }
  });
}

const HEX_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** capability らしい長い乱数列（32 字以上の英数字で数字と英字を含む）。sha1/sha256/UUID は残す。 */
export function redactTokens(s) {
  return String(s).replace(/[A-Za-z0-9_-]{32,}/g, (t) => {
    if (HEX_ID.test(t) || UUID.test(t)) return t;
    return /[0-9]/.test(t) && /[A-Za-z]/.test(t) ? R : t;
  });
}

/** public 用: /Users/<実名> の実名部分。 */
export function redactHomeName(s) {
  return String(s).replace(/\/Users\/[^\/\s]+/g, '/Users/<user>');
}

export function redactString(s, opts = {}) {
  let t = redactHeaders(s);
  t = redactEnv(t);
  t = redactSecretPaths(t);
  t = redactUrls(t, opts);
  if (opts.public) t = redactHomeName(t);
  if (opts.tokens !== false) t = redactTokens(t);
  return t;
}

const ID_KEYS = new Set(['jobId', 'inputSha256', 'sha256']);
/** 値を再帰的に伏せる。識別子の項目（job ID・sha256）には乱数列の規則を当てない。env/environment の値は全て伏せる。 */
export function redactDeep(v, opts = {}, key = '') {
  if (typeof v === 'string') return redactString(v, { ...opts, tokens: ID_KEYS.has(key) ? false : opts.tokens });
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, opts, key));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      out[k] = /^env(?:ironment)?$/i.test(k) && x && typeof x === 'object' && !Array.isArray(x)
        ? Object.fromEntries(Object.keys(x).map((n) => [n, R]))
        : redactDeep(x, opts, k);
    }
    return out;
  }
  return v;
}

// ---------- 記録の検査・状態 ----------

const KEYS = ['step', 'host', 'startedAt', 'endedAt', 'command', 'exitCode', 'jobId', 'product', 'version', 'inputSha256', 'outputs', 'verify', 'note', 'status'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const HEX64 = /^[0-9a-f]{64}$/i;
const isTime = (v) => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v));
const optStr = (v) => v === undefined || v === null || typeof v === 'string';

export function validateRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return ['記録がオブジェクトでない'];
  const e = [];
  for (const k of Object.keys(rec)) if (!KEYS.includes(k)) e.push(`未知の項目: ${k}`);
  if (typeof rec.step !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rec.step)) e.push('step が不正');
  if (typeof rec.host !== 'string' || !rec.host) e.push('host が不正');
  if (!isTime(rec.startedAt)) e.push('startedAt が ISO 日時でない');
  if (rec.endedAt !== undefined && rec.endedAt !== null) {
    if (!isTime(rec.endedAt)) e.push('endedAt が ISO 日時でない');
    else if (isTime(rec.startedAt) && Date.parse(rec.endedAt) < Date.parse(rec.startedAt)) e.push('endedAt が startedAt より前');
  }
  for (const k of ['command', 'jobId', 'product', 'version', 'note']) if (!optStr(rec[k])) e.push(`${k} が文字列でない`);
  if (rec.exitCode !== undefined && rec.exitCode !== null && !Number.isInteger(rec.exitCode)) e.push('exitCode が整数でない');
  if (rec.inputSha256 !== undefined && rec.inputSha256 !== null && !(typeof rec.inputSha256 === 'string' && HEX64.test(rec.inputSha256))) e.push('inputSha256 が 64 桁の 16 進でない');
  if (rec.outputs !== undefined && rec.outputs !== null) {
    if (!Array.isArray(rec.outputs)) e.push('outputs が配列でない');
    else rec.outputs.forEach((o, i) => {
      if (!o || typeof o.name !== 'string' || !o.name) e.push(`outputs[${i}].name が不正`);
      if (!o || typeof o.sha256 !== 'string' || !HEX64.test(o.sha256)) e.push(`outputs[${i}].sha256 が不正`);
      if (!o || !Number.isInteger(o.bytes) || o.bytes < 0) e.push(`outputs[${i}].bytes が不正`);
    });
  }
  if (rec.verify !== undefined && rec.verify !== null) {
    const c = rec.verify && rec.verify.checks;
    if (!c || typeof c !== 'object' || Array.isArray(c)) e.push('verify.checks が無い');
    else for (const [n, x] of Object.entries(c)) if (!x || !['pass', 'fail', 'skip'].includes(x.status)) e.push(`verify.checks.${n}.status が不正`);
  }
  if (rec.status !== undefined && rec.status !== null && !['fail', 'skip'].includes(rec.status)) e.push('status は fail か skip だけ（合格は書けない）');
  return e;
}

/** 'pass' | 'fail' | 'skip'。合格は実測（exitCode 0 か verify の pass）からだけ導く。 */
export function statusOf(rec) {
  if (rec.status === 'fail') return 'fail';
  if (rec.status === 'skip') return 'skip';
  if (typeof rec.exitCode === 'number' && rec.exitCode !== 0) return 'fail';
  if (rec.verify) {
    const cs = Object.values(rec.verify.checks || {}).map((c) => c.status);
    if (rec.verify.overall === 'fail' || cs.includes('fail')) return 'fail';
    return cs.includes('pass') ? 'pass' : 'skip';
  }
  return rec.exitCode === 0 ? 'pass' : 'skip';
}

/** 合成 fixture（sbd-/r10- で始まる製品名）だけ詳細を公開してよい。それ以外（登録製品・製品名なし）は既定で伏せる。 */
export function isSynthetic(product) {
  return typeof product === 'string' && /^(?:sbd|r10)-/.test(product);
}

export function readRecords(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { records: [], errors: [`記録 file を読めない: ${e.code || e.message}`] }; }
  const records = [];
  const errors = [];
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let r;
    try { r = JSON.parse(line); } catch { errors.push(`${i + 1} 行目: JSON として読めない`); return; }
    const v = validateRecord(r);
    if (v.length) errors.push(`${i + 1} 行目: ${v.join(' / ')}`);
    else records.push(r);
  });
  return { records, errors };
}

// ---------- 整形 ----------

const cell = (s) => String(s ?? '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function verifyLines(v) {
  const out = ['', '| 項目 | 結果 | 詳細 |', '|---|---|---|'];
  for (const [n, c] of Object.entries(v.checks || {})) out.push(`| ${cell(n)} | ${LABEL[c.status] || c.status} | ${cell(c.detail || '')} |`);
  const f = Object.entries(v.facts || {});
  if (f.length) { out.push('', '実測値:'); for (const [k, x] of f) out.push(`- ${k}: ${cell(x)}`); }
  return out;
}

export function renderInternal(records) {
  const rs = records.map((r) => redactDeep(r, { public: false }));
  const out = ['# 証跡（内部用）', '', `記録 ${rs.length} 件`, '', '| step | 結果 | host | 開始 | job | 製品 |', '|---|---|---|---|---|---|'];
  rs.forEach((r, i) => out.push(`| ${cell(r.step)} | ${LABEL[statusOf(records[i])]} | ${cell(r.host)} | ${cell(r.startedAt)} | ${cell(r.jobId)} | ${cell(r.product)} |`));
  rs.forEach((r, i) => {
    out.push('', `## ${r.step} — ${LABEL[statusOf(records[i])]}`, '');
    out.push(`- host: ${r.host}`, `- 時刻: ${r.startedAt} → ${r.endedAt ?? '-'}`);
    out.push(`- command: ${r.command ? '`' + String(r.command).replace(/`/g, "'") + '`' : '-'}`, `- exitCode: ${r.exitCode ?? '-'}`);
    out.push(`- jobId: ${r.jobId ?? '-'}`, `- 製品/版: ${r.product ?? '-'} ${r.version ?? ''}`.trimEnd(), `- inputSha256: ${r.inputSha256 ?? '-'}`);
    if (r.outputs?.length) { out.push('- outputs:'); for (const o of r.outputs) out.push(`  - ${o.name}  sha256=${o.sha256}  bytes=${o.bytes}`); }
    if (r.verify) out.push(...verifyLines(r.verify));
    if (r.note) out.push('', `備考: ${r.note}`);
  });
  return out.join('\n') + '\n';
}

export function renderPublic(records) {
  const out = ['# 証跡（公開用・合否のみ）', '', '| step | 結果 | job ID |', '|---|---|---|'];
  for (const r of records) out.push(`| ${cell(r.step)} | ${LABEL[statusOf(r)]} | ${cell(redactString(r.jobId ?? '-', { public: true, tokens: false }))} |`);
  for (const r0 of records.filter((x) => isSynthetic(x.product))) {
    const r = redactDeep(r0, { public: true });
    out.push('', `## ${r.step}（合成 fixture）— ${LABEL[statusOf(r0)]}`, '');
    out.push(`- 製品/版: ${r.product} ${r.version ?? ''}`.trimEnd(), `- jobId: ${r.jobId ?? '-'}`, `- inputSha256: ${r.inputSha256 ?? '-'}`);
    if (r.outputs?.length) { out.push('- outputs:'); for (const o of r.outputs) out.push(`  - ${o.name}  sha256=${o.sha256}  bytes=${o.bytes}`); }
    if (r.verify) out.push(...verifyLines(r.verify));
    if (r.note) out.push('', `備考: ${r.note}`);
  }
  return out.join('\n') + '\n';
}

// ---------- check ----------

export function loadChecklist(file) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!c || !Array.isArray(c.steps) || !c.steps.length) throw new Error('checklist に steps が無い');
  const seen = new Set();
  for (const s of c.steps) {
    if (!s.id || seen.has(s.id)) throw new Error(`checklist の step ID が無いか重複: ${s.id}`);
    if (typeof s.required !== 'boolean') throw new Error(`checklist の required が真偽でない: ${s.id}`);
    seen.add(s.id);
  }
  return c;
}

/** 各 step の最後の記録で判定する。必須 step が合格でなければ problems に入る（欠け・不合格・未実施）。 */
export function checkRecords(checklist, records) {
  const latest = new Map();
  const failedBefore = new Map();
  for (const r of records) {
    const prev = latest.get(r.step);
    if (prev && statusOf(prev) === 'fail') failedBefore.set(r.step, (failedBefore.get(r.step) || 0) + 1);
    latest.set(r.step, r);
  }
  const rows = [];
  const problems = [];
  for (const st of checklist.steps) {
    const rec = latest.get(st.id);
    let status = 'missing';
    let why = '';
    if (rec) {
      status = statusOf(rec);
      if (status === 'pass' && st.requiresJob && !rec.jobId) { status = 'fail'; why = 'jobId が無い'; }
      if (status === 'pass' && st.requiresVerify && !rec.verify) { status = 'fail'; why = 'verify の実測が無い'; }
      if (status === 'pass' && st.requiresOutputs && !(rec.outputs || []).length) { status = 'fail'; why = 'outputs（sha256）が無い'; }
      if (failedBefore.get(st.id)) why += `${why ? ' / ' : ''}過去に不合格 ${failedBefore.get(st.id)} 件（再実施）`;
    }
    rows.push({ id: st.id, required: st.required, status, why });
    if (st.required && status !== 'pass') problems.push({ id: st.id, status, why });
  }
  const ids = new Set(checklist.steps.map((s) => s.id));
  return { rows, problems, unknown: [...latest.keys()].filter((k) => !ids.has(k)) };
}

export function renderCheck(res) {
  const req = res.rows.filter((r) => r.required);
  const ok = req.filter((r) => r.status === 'pass').length;
  const out = [`必須 ${req.length} 件中 合格 ${ok} / 欠け ${req.filter((r) => r.status === 'missing').length} / 不合格 ${req.filter((r) => r.status === 'fail').length} / 未実施 ${req.filter((r) => r.status === 'skip').length}`, ''];
  for (const r of res.rows) out.push(`${r.required ? '必須' : '任意'}  ${r.id}  ${LABEL[r.status]}${r.why ? '  ' + r.why : ''}`);
  if (res.unknown.length) out.push('', `checklist に無い step: ${res.unknown.join(', ')}`);
  out.push('', res.problems.length ? `判定: 未完了（${res.problems.map((p) => p.id).join(', ')}）` : '判定: 必須 step はすべて合格');
  return out.join('\n') + '\n';
}

// ---------- CLI ----------

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--public') o.public = true;
    else if (a.startsWith('--')) {
      if (argv[i + 1] === undefined) throw new Error(`${a} の値が無い`);
      o[a.slice(2)] = argv[++i];
    } else o._.push(a);
  }
  return o;
}

export function main(argv) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  const cmd = o._[0];
  const file = o.file || process.env.SBD_EVIDENCE;
  if (!['append', 'render', 'check'].includes(cmd) || !file) {
    console.error('usage: evidence.mjs <append|render|check> --file <records.jsonl> [--public] [--out <md>] [--checklist <json>]');
    return 2;
  }
  if (cmd === 'append') {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { console.error('stdin が JSON として読めない'); return 2; }
    const errs = validateRecord(rec);
    if (errs.length) { console.error(`記録を拒否: ${errs.join(' / ')}`); return 2; }
    if (rec.inputSha256) rec.inputSha256 = rec.inputSha256.toLowerCase();
    const safe = redactDeep(rec, { public: false });
    fs.appendFileSync(file, JSON.stringify(safe) + '\n', { mode: 0o600 });
    console.log(`appended: ${safe.step} (${LABEL[statusOf(safe)]})`);
    return 0;
  }
  const { records, errors } = readRecords(file);
  if (errors.length) { console.error(`記録 file が不正（処理しない）:\n${errors.join('\n')}`); return 2; }
  if (cmd === 'render') {
    const md = o.public ? renderPublic(records) : renderInternal(records);
    if (o.out) fs.writeFileSync(o.out, md, { mode: 0o600 }); else process.stdout.write(md);
    return 0;
  }
  let res;
  try { res = checkRecords(loadChecklist(o.checklist || path.join(HERE, 'checklist.json')), records); } catch (e) { console.error(`checklist を読めない: ${e.message}`); return 2; }
  process.stdout.write(renderCheck(res));
  return res.problems.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
