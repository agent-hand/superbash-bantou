// r10-sock-config.cjs の手元の試験（偽の config だけを使う）。使い方: node r10-sock-config-test.cjs <r10-sock-config.cjs>
const fs = require('fs'), cp = require('child_process'), os = require('os'), path = require('path');
const target = process.argv[2] || path.join(__dirname, 'r10-sock-config.cjs'); // 引数が無い時（node --test が拾った時）は同じ場所の物を試す
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r10sock-'));
const base = () => ({
  dataDir: '/x/data',
  sockets: [{ path: '/x/run/remote.sock', principal: 'r4-remote', mode: '666' }],
  upload: { listen: { host: '127.0.0.1', port: 1 }, publicBase: 'https://127.0.0.1:1', tls: { cert: 'a', key: 'b' }, ttlSeconds: 60 },
  projects: {
    'bantou-desktop': { kinds: ['app-archive'], signing: { method: 'self-signed', certSha1: 'aa', certSha256: 'bb' }, grants: { 'r4-remote': ['upload', 'verify', 'publish'] } },
    'synthetic-cli': { kinds: ['cli-archive'], signing: { method: 'adhoc' }, grants: { 'r4-remote': ['upload', 'verify'] } },
    nogrant: { kinds: ['cli-archive'], signing: { method: 'adhoc' } },
  },
  signing: { keychain: 'k' },
});
const OK = ['/x/run/sign.sock', 'r10-sign', 'r4-remote'];
let fail = 0;
const run = (name, cfg, args, wantOk) => {
  const f = path.join(d, name + '.json');
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  const b = fs.readFileSync(f, 'utf8');
  const r = cp.spawnSync(process.execPath, [target, f, ...args], { encoding: 'utf8' });
  const a = fs.readFileSync(f, 'utf8');
  const ok = r.status === 0;
  const pass = ok === wantOk && (ok || a === b) && !fs.existsSync(f + '.r10s-tmp');
  if (!pass) fail += 1;
  const msg = ok ? r.stdout.trim() : (r.stderr.split('\n').find((l) => l.includes('Error')) || '').trim();
  console.log((pass ? 'PASS' : 'FAIL') + ' ' + name + ' rc=' + r.status + ' changed=' + (a !== b) + ' | ' + msg.slice(0, 170));
  return { f, a };
};
const r1 = run('ok', base(), OK, true);
const c = JSON.parse(r1.a), o = base();
const checks = {
  sockets_2: c.sockets.length === 2 && JSON.stringify(c.sockets[0]) === JSON.stringify(o.sockets[0]) && JSON.stringify(c.sockets[1]) === JSON.stringify({ path: '/x/run/sign.sock', principal: 'r10-sign', mode: '600' }),
  policies_only_new: JSON.stringify(Object.keys(c.policies)) === '["r10-sign"]' && c.policies['r10-sign'].signing.certSha1 === 'aa' && c.policies['r10-sign'].grants === undefined,
  grants_copied: JSON.stringify(c.projects['bantou-desktop'].grants['r10-sign']) === '["upload","verify","publish"]' && JSON.stringify(c.projects['synthetic-cli'].grants['r10-sign']) === '["upload","verify"]',
  old_grants_kept: JSON.stringify(c.projects['bantou-desktop'].grants['r4-remote']) === '["upload","verify","publish"]',
  nogrant_untouched: c.projects.nogrant.grants === undefined,
  upload_signing_same: JSON.stringify(c.upload) === JSON.stringify(o.upload) && JSON.stringify(c.signing) === JSON.stringify(o.signing) && c.dataDir === o.dataDir,
  file_mode_600: (fs.statSync(r1.f).mode & 0o777) === 0o600,
  readAs_new_reads_old: JSON.stringify(c.readAs) === '{"r10-sign":["r4-remote"]}',
};
for (const [k, v] of Object.entries(checks)) { if (!v) fail += 1; console.log((v ? 'PASS' : 'FAIL') + ' ok:' + k); }
run('rej-second-apply', c, OK, false);
run('rej-path-exists', base(), ['/x/run/remote.sock', 'r10-sign', 'r4-remote'], false);
run('rej-other-dir', base(), ['/x/other/sign.sock', 'r10-sign', 'r4-remote'], false);
run('rej-same-principal', base(), ['/x/run/sign.sock', 'r4-remote', 'r4-remote'], false);
const p5 = base(); p5.policies = { 'r4-remote': { kinds: ['cli-archive'] } };
run('rej-old-has-policy', p5, OK, false);
const p6 = base(); p6.projects['bantou-desktop'].signing = { method: 'adhoc' };
run('rej-ref-shape', p6, OK, false);
const p7 = base(); p7.readAs = { other: ['r4-remote'] };
run('rej-readas-exists', p7, OK, false);
fs.rmSync(d, { recursive: true, force: true });
console.log('fail=' + fail);
process.exit(fail ? 1 : 0);
