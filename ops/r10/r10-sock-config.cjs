// agent-hand/superbash#10 案 (b): 署名専用の socket（mode 600・新しい主体）と、その主体の固定ポリシーを足す（mac200 の上で root で実行）。
// 使い方: node r10-sock-config.cjs <config.json> <新しい socket の path> <新しい主体> <今の入口の主体>
// 変える物: sockets へ 1 本追加、policies.<新しい主体>、各製品の grants.<新しい主体>（今の入口の主体と同じ権限の写し）、readAs.<新しい主体>=[今の入口の主体]（過去のジョブの参照の引き継ぎ）。
// 変えない物: 既存の socket、upload、signing、製品のそのほかの項目。今の入口の主体には policies を付けない。
// 戻すのはこの script ではなく、控えの config.json の置き戻し（r10-sock.sh rollback）。
const fs = require('fs');
const path = require('path');
const [file, sockPath, np, op] = process.argv.slice(2);
if (!file || !sockPath || !np || !op) throw new Error('usage: r10-sock-config.cjs <config.json> <socket path> <new principal> <current principal>');
if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(np) || np === op) throw new Error('新しい主体の名前が不正、または今の主体と同じ: ' + np);
const c = JSON.parse(fs.readFileSync(file, 'utf8'));
const st = fs.statSync(file);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
if (!Array.isArray(c.sockets) || !isObj(c.projects) || !isObj(c.upload) || !isObj(c.upload.tls) || !isObj(c.signing)) throw new Error('config の形が想定と違う');
const olds = c.sockets.filter((s) => s.principal === op);
if (olds.length !== 1) throw new Error('今の主体の socket が 1 本ではない: ' + op + ' (' + olds.length + ')');
if (path.dirname(sockPath) !== path.dirname(olds[0].path) || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.sock$/.test(path.basename(sockPath))) throw new Error('socket は今の socket と同じ dir の <名前>.sock だけ');
if (c.sockets.some((s) => s.path === sockPath)) throw new Error('その path の socket が既にある');
if (c.sockets.some((s) => s.principal === np)) throw new Error('新しい主体の socket が既にある: ' + np);
if (isObj(c.policies) && c.policies[np] !== undefined) throw new Error('新しい主体の policy が既にある: ' + np);
if (c.readAs !== undefined) throw new Error('readAs が既にある（想定していない形）');
if (isObj(c.policies) && c.policies[op] !== undefined) throw new Error('今の主体に policy がある（mode 600 でない socket へ署名の機能が開いている）: ' + op);
for (const [k, p] of Object.entries(c.projects)) {
  if (!isObj(p)) throw new Error('projects の形が想定と違う: ' + k);
  if (isObj(p.grants) && p.grants[np] !== undefined) throw new Error('新しい主体の grants が既にある: ' + k);
}
const ref = c.projects['bantou-desktop'] && c.projects['bantou-desktop'].signing; // 既存の登録と同じ方式・同じ証明書の指紋を写す（鍵は作らない）
if (!ref || ref.method !== 'self-signed' || !ref.certSha1 || !ref.certSha256) throw new Error('本番の登録の形が想定と違う');
// 足した物を除いた形。書き換えの前後で一致しなければ書かない
const rest = () => JSON.stringify({
  keys: Object.keys(c).filter((k) => k !== 'policies' && k !== 'readAs'),
  sockets: c.sockets.filter((s) => s.principal !== np),
  upload: c.upload,
  signing: c.signing,
  dataDir: c.dataDir,
  policies: Object.fromEntries(Object.entries(c.policies || {}).filter(([k]) => k !== np)),
  projects: Object.fromEntries(Object.entries(c.projects).map(([k, p]) => { const g = { ...(p.grants || {}) }; delete g[np]; return [k, { ...p, grants: g }]; })),
});
const before = rest();
c.sockets = [...c.sockets, { path: sockPath, principal: np, mode: '600' }];
c.policies = { ...(c.policies || {}), [np]: { kinds: ['cli-archive', 'app-archive'], maxBytes: 52428800, arch: ['arm64'], signing: { method: 'self-signed', certSha1: ref.certSha1, certSha256: ref.certSha256, runtime: true } } };
c.readAs = { [np]: [op] }; // 新しい主体は、今の入口の主体のジョブを参照できる（過去の履歴の引き継ぎ。逆向きは無い）
let copied = 0;
for (const p of Object.values(c.projects)) {
  if (isObj(p.grants) && Array.isArray(p.grants[op])) { p.grants = { ...p.grants, [np]: [...p.grants[op]] }; copied += 1; }
}
if (rest() !== before) throw new Error('足した物以外が変わった');
const tmp = file + '.r10s-tmp';
fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n', { mode: st.mode & 0o777 });
fs.chownSync(tmp, st.uid, st.gid);
fs.renameSync(tmp, file);
console.log('config: sockets=' + c.sockets.map((s) => s.principal + ':' + s.mode).join(',') + ' policies=' + Object.keys(c.policies).join(',') + ' grants_copied=' + copied + '/' + Object.keys(c.projects).length + ' readAs=' + JSON.stringify(c.readAs) + ' listen=' + c.upload.listen.host + ':' + c.upload.listen.port);
