#!/usr/bin/env node
// #10 の呼出元の通し: 既存の MCP 接続だけで、受付 → PUT → submit(verify) → status → prepare-download → GET → 照合。
// ssh・port 転送・scp は使わない。発行された URL へそのまま送る（https だけ）。URL は出力しない。
// 使い方:
//   node remote-sign.mjs --mcp <MCP の URL> --project <id> --version <版> --kind <app-archive|cli-archive> --file <入力> --out <出力 dir> [--cacert <pem>]
//   node remote-sign.mjs --cli <release の cli.mjs> --socket <service の socket> ...（手元の試験用。葉を直接呼ぶ）
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  if (!argv[i].startsWith('--') || argv[i + 1] === undefined) { console.log(`引数を読めない: ${argv[i]}`); process.exit(2); }
  opt[argv[i].slice(2)] = argv[i + 1];
}
const need = ['project', 'version', 'kind', 'file', 'out'];
if (need.some((k) => !opt[k]) || (!opt.mcp && !(opt.cli && opt.socket)) || !fs.existsSync(opt.file)) {
  console.log('usage: remote-sign.mjs (--mcp <url> | --cli <cli.mjs> --socket <path>) --project <id> --version <v> --kind <kind> --file <input> --out <dir> [--cacert <pem>] [--name <artifact>]');
  process.exit(2);
}
const CA = opt.cacert ? fs.readFileSync(opt.cacert) : undefined;
const redact = (s) => String(s).replace(/https?:\/\/[^\s"'\\]+/g, '<url>');
const safe = (j) => redact(JSON.stringify(j));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kebab = (k) => k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());

let sid = null;
let rpcId = 0;
async function rpc(method, params, notify = false) {
  const id = notify ? undefined : ++rpcId;
  const res = await fetch(opt.mcp, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sid ? { 'Mcp-Session-Id': sid } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', ...(notify ? {} : { id }), method, ...(params ? { params } : {}) }),
  });
  if (res.headers.get('mcp-session-id')) sid = res.headers.get('mcp-session-id');
  const text = await res.text();
  if (notify) return null;
  for (const line of text.split('\n')) {
    const m = line.match(/^(?:data: )?(\{.*\})\s*$/);
    if (!m) continue;
    try { const j = JSON.parse(m[1]); if (j.id === id) return j; } catch {}
  }
  throw new Error(`MCP の応答を読めない（HTTP ${res.status}）: ${redact(text).slice(0, 300)}`);
}

function parseLoose(text) {
  let json = null;
  try { json = JSON.parse(text); } catch {
    const a = text.indexOf('{');
    const b = text.lastIndexOf('}');
    if (a >= 0 && b > a) { try { json = JSON.parse(text.slice(a, b + 1)); } catch {} }
  }
  if (json && typeof json.stdout === 'string') { try { json = JSON.parse(json.stdout); } catch {} }
  return json;
}

/** 葉を 1 回呼ぶ。name は 'release status' の形、args は MCP と同じ camelCase。 */
async function command(name, args) {
  if (opt.mcp) {
    const r = await rpc('tools/call', { name: 'superbash-command', arguments: { name, args } });
    if (r.error) return { json: null, raw: redact(JSON.stringify(r.error)) };
    const text = (r.result?.content || []).map((c) => c.text || '').join('\n');
    return { json: parseLoose(text), raw: redact(text).slice(0, 600) };
  }
  const flags = Object.entries(args).flatMap(([k, v]) => ['--' + kebab(k), String(v)]);
  const r = spawnSync(process.execPath, [opt.cli, ...name.split(' ').slice(1), ...flags], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, RELEASE_SERVICE_SOCKET: opt.socket } });
  return { json: parseLoose(r.stdout || ''), raw: redact((r.stdout || '') + (r.stderr || '')).slice(0, 600) };
}

function httpsUrl(u) {
  const url = new URL(u);
  if (url.protocol !== 'https:') throw new Error('https でない受け渡し先は使わない');
  // 受け渡し先は MCP の接続先と同じ host だけ（MCP の応答が指す任意の host へは送らない）
  if (opt.mcp) {
    const LOOP = new Set(['localhost', '127.0.0.1', '[::1]']);
    const a = url.hostname.toLowerCase();
    const b = new URL(opt.mcp).hostname.toLowerCase();
    if (a !== b && !(LOOP.has(a) && LOOP.has(b))) throw new Error('受け渡し先の host が MCP の接続先と違う');
  }
  return url;
}

/**
 * 受け渡し口の TLS の設定。MCP の応答に証明書（tls.cert_pem・tls.cert_sha256）があれば、その 1 枚に固定する
 * （SAN や公開 CA には頼らない。相手の証明書がその 1 枚と同じ時だけ送る）。無ければ --cacert か既定の CA。
 */
function tlsOpts(pin) {
  if (pin === undefined || pin === null) return { ca: CA };
  if (typeof pin !== 'object' || typeof pin.cert_pem !== 'string' || typeof pin.cert_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pin.cert_sha256)) throw new Error('応答の証明書の形が不正');
  let fp;
  try { fp = new crypto.X509Certificate(pin.cert_pem).fingerprint256.replace(/:/g, '').toLowerCase(); } catch { throw new Error('応答の証明書を読めない'); }
  if (fp !== pin.cert_sha256) throw new Error('応答の証明書と SHA-256 が合わない');
  return {
    ca: pin.cert_pem,
    checkServerIdentity: (_host, cert) => (crypto.createHash('sha256').update(cert.raw).digest('hex') === fp ? undefined : new Error('接続先の証明書が応答の証明書と違う')),
  };
}

function put(u, method, headers, file, bytes, pin) {
  return new Promise((resolve, reject) => {
    const req = https.request(httpsUrl(u), { method, headers: { ...headers, 'Content-Length': bytes }, ...tlsOpts(pin) }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.setTimeout(600000, () => req.destroy(new Error('PUT が時間内に終わらない')));
    fs.createReadStream(file).on('error', reject).pipe(req);
  });
}

function get(u, dest, pin) {
  return new Promise((resolve, reject) => {
    const req = https.get(httpsUrl(u), { ...tlsOpts(pin) }, (res) => {
      if (res.statusCode !== 200) { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); return; }
      const h = crypto.createHash('sha256');
      let n = 0;
      res.on('data', (d) => { h.update(d); n += d.length; });
      pipeline(res, fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 })).then(() => resolve({ status: 200, sha256: h.digest('hex'), bytes: n }), reject);
    });
    req.on('error', reject);
    req.setTimeout(600000, () => req.destroy(new Error('GET が時間内に終わらない')));
  });
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    let n = 0;
    fs.createReadStream(file).on('data', (d) => { h.update(d); n += d.length; }).on('error', reject).on('end', () => resolve({ sha256: h.digest('hex'), bytes: n }));
  });
}

let failed = false;
const summary = {};
try {
  const input = await hashFile(opt.file);
  console.log(`client: ${os.hostname().replace(/\..*/, '')} ${os.arch()} / 入口=${opt.mcp ? 'mcp' : 'cli'} / ${opt.project} ${opt.version} ${opt.kind}`);
  console.log(`input: bytes=${input.bytes} sha256=${input.sha256}`);
  if (opt.mcp) {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'r10-remote-sign', version: '0' } });
    console.log(`initialize: ${JSON.stringify(init.result?.serverInfo)}`);
    await rpc('notifications/initialized', undefined, true);
  }

  const p = await command('release prepare-upload', { project: opt.project, version: opt.version, kind: opt.kind, bytes: String(input.bytes), sha256: input.sha256 });
  if (!p.json?.upload?.url) throw new Error(`prepare-upload が失敗: ${p.json?.error_code || p.raw}`);
  console.log(`prepare-upload: upload_id=${p.json.upload_id} expires_at=${p.json.expires_at}`);
  const putStatus = await put(p.json.upload.url, p.json.upload.method, p.json.upload.headers || {}, opt.file, input.bytes, p.json.upload.tls);
  console.log(`PUT: http=${putStatus}`);
  if (putStatus < 200 || putStatus > 299) throw new Error('PUT が失敗');

  const s = await command('release submit', { project: opt.project, version: opt.version, mode: 'verify', uploadId: p.json.upload_id });
  if (!s.json?.job_id) throw new Error(`submit が失敗: ${s.json?.error_code || s.raw}`);
  console.log(`submit: job_id=${s.json.job_id} state=${s.json.state}`);

  let st = null;
  let last = '';
  for (let i = 0; i < 200; i++) {
    st = (await command('release status', { jobId: s.json.job_id })).json;
    const now = `${st?.state}/${st?.stage ?? '-'}`;
    if (now !== last) { console.log(`  ... ${now}`); last = now; }
    if (st && ['succeeded', 'failed'].includes(st.state)) break;
    await sleep(opt.mcp ? 3000 : 200);
  }
  console.log(`status: ${safe(st)}`);
  if (st?.state !== 'succeeded') throw new Error(`ジョブが完了しない: state=${st?.state} error_code=${st?.error_code}`);

  const names = opt.name ? [opt.name] : (st.artifacts || []).map((a) => a.name);
  if (!names.length) throw new Error('status に artifacts が無い');
  fs.mkdirSync(opt.out, { recursive: true });
  summary.job_id = s.json.job_id;
  summary.input = input;
  summary.signing = st.signing;
  summary.artifacts = [];
  for (const name of names) {
    if (name !== path.basename(name) || name.startsWith('.')) throw new Error('成果物の名前が file 名でない');
    const dest = path.join(opt.out, name);
    // 既存の file は消さない・上書きしない（取得は一時名へ書き、照合の後にだけ正の名前へ置く）
    if (fs.existsSync(dest)) throw new Error(`出力先に同名の file が既にある（消さない）: ${name}`);
    let done = null;
    // 途中切断・期限切れは、取得口を発行し直して 1 回だけやり直す
    for (let attempt = 1; attempt <= 2 && !done; attempt++) {
      const d = await command('release prepare-download', { jobId: s.json.job_id, name });
      if (!d.json?.download?.url) throw new Error(`prepare-download が失敗: ${d.json?.error_code || d.raw}`);
      const tmp = path.join(opt.out, `.${name}.part-${crypto.randomBytes(6).toString('hex')}`);
      let got;
      try { got = await get(d.json.download.url, tmp, d.json.download.tls); } catch (e) { got = { status: 0, error: redact(e.message) }; }
      const ok = got.status === 200 && got.sha256 === d.json.artifact.sha256 && got.bytes === d.json.artifact.bytes;
      console.log(`GET ${name}（${attempt} 回目）: http=${got.status} bytes=${got.bytes ?? '-'} 照合=${ok ? '一致' : '不一致'}${got.error ? ' ' + got.error : ''}`);
      if (ok) done = { name, sha256: got.sha256, bytes: got.bytes, download_id: d.json.download_id, file: dest };
      else fs.rmSync(tmp, { force: true });
      if (ok) {
        // link は既存の file があると失敗する（上書きしない）
        try { fs.linkSync(tmp, dest); } catch (e) { fs.rmSync(tmp, { force: true }); throw new Error(`出力先へ置けない（${e.code || 'error'}）: ${name}`); }
        fs.rmSync(tmp, { force: true });
      }
    }
    if (!done) throw new Error(`${name} を取得できない`);
    summary.artifacts.push(done);
  }
  console.log(`summary: ${safe(summary)}`);
} catch (e) {
  failed = true;
  console.log(`失敗: ${redact(e.message)}`);
}
console.log(`\nresult=${failed ? 'FAILED' : 'OK'}`);
process.exit(failed ? 1 : 0);
