// 使い方: node mcp-probe.mjs init <url> <jobId> <sid の保存先> / node mcp-probe.mjs reuse <url> <jobId> <sid の file>
import fs from 'node:fs';
const [mode, url, job, sidFile] = process.argv.slice(2);
let id = 0;
async function post(body, sid) {
  const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (sid) { h['mcp-session-id'] = sid; h['mcp-protocol-version'] = '2025-03-26'; }
  const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  let msg = null;
  for (const line of text.split(/\r?\n/)) {
    const s = line.startsWith('data:') ? line.slice(5).trim() : line.trim();
    if (!s.startsWith('{')) continue;
    try { const j = JSON.parse(s); if (j.result || j.error) msg = j; } catch {}
  }
  return { status: r.status, sid: r.headers.get('mcp-session-id'), msg, text };
}
async function init() {
  const r = await post({ jsonrpc: '2.0', id: ++id, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'r10-probe', version: '0.0.1' } } });
  if (r.status !== 200 || !r.msg || r.msg.error) throw new Error(`initialize が失敗: status=${r.status} ${r.text.slice(0, 200)}`);
  const n = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, r.sid);
  console.log(`initialize status=${r.status} sid=${r.sid ? 'あり' : '無し'} initialized_status=${n.status}`);
  return r.sid || '';
}
async function call(sid, label) {
  let r;
  try { r = await post({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'superbash-command', arguments: { name: 'release status', args: { jobId: job } } } }, sid || undefined); }
  catch (e) { console.log(`${label} 例外=${String(e && e.message).slice(0, 160)}`); return false; }
  const s = r.msg ? JSON.stringify(r.msg) : '';
  const ok = r.status === 200 && !!r.msg && !r.msg.error && !(r.msg.result && r.msg.result.isError) && s.includes(job);
  const show = (s || r.text).replace(/[0-9A-Fa-f]{40,}/g, '<hex>').replace(/https?:\/\/[^ "\\]+/g, '<url>').slice(0, 300);
  console.log(`${label} status=${r.status} ok=${ok} body=${show}`);
  return ok;
}
try {
  if (mode === 'init') {
    const sid = await init();
    const ok = await call(sid, 'call(新しい session)');
    fs.writeFileSync(sidFile, sid);
    process.exit(ok ? 0 : 1);
  } else if (mode === 'reuse') {
    const old = fs.readFileSync(sidFile, 'utf8').trim();
    console.log(`old_sid=${old ? 'あり' : '無し'}`);
    const ok1 = await call(old, 'call(切替前の session)');
    if (ok1) { console.log('reconnect=切替前の session のまま通った'); process.exit(0); }
    const sid = await init();
    const ok2 = await call(sid, 'call(張り直した session)');
    console.log(`reconnect=${ok2 ? '張り直して通った' : '失敗'}`);
    process.exit(ok2 ? 0 : 1);
  } else { console.log('mode は init か reuse'); process.exit(2); }
} catch (e) { console.log(`失敗: ${String(e && e.message).slice(0, 300)}`); process.exit(1); }
