// agent-hand/superbash#10: 既存の主体（入口 7391 の socket の主体）へ固定ポリシーを足す（mac200 の上で root で実行）。
// 使い方: node r10-entry-config.cjs <config.json> <principal>
// 変える物: policies.<principal> だけ。sockets・upload・signing・projects は変えない。戻すのは控えの config.json の置き戻し（r10-entry.sh rollback）。
const fs = require('fs');
const [file, principal] = process.argv.slice(2);
if (!file || !principal) throw new Error('usage: r10-entry-config.cjs <config.json> <principal>');
const c = JSON.parse(fs.readFileSync(file, 'utf8'));
const st = fs.statSync(file);
const socks = (c.sockets || []).filter((s) => s.principal === principal);
if (socks.length !== 1) throw new Error('主体の socket が 1 本ではない: ' + principal + ' (' + socks.length + ')');
if (c.policies && c.policies[principal] !== undefined) throw new Error('この主体の policy が既にある: ' + principal);
const ref = c.projects && c.projects['bantou-desktop'] && c.projects['bantou-desktop'].signing; // 既存の登録と同じ方式・同じ証明書の指紋を写す（鍵は作らない）
if (!ref || ref.method !== 'self-signed' || !ref.certSha1 || !ref.certSha256 || !c.signing || !c.upload || !c.upload.tls) throw new Error('本番の登録の形が想定と違う');
const before = JSON.stringify({ sockets: c.sockets, upload: c.upload, signing: c.signing, projects: c.projects });
c.policies = { ...(c.policies || {}), [principal]: { kinds: ['cli-archive', 'app-archive'], maxBytes: 52428800, arch: ['arm64'], signing: { method: 'self-signed', certSha1: ref.certSha1, certSha256: ref.certSha256, runtime: true } } };
if (JSON.stringify({ sockets: c.sockets, upload: c.upload, signing: c.signing, projects: c.projects }) !== before) throw new Error('policies 以外が変わった');
const tmp = file + '.r10e-tmp';
fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n', { mode: st.mode & 0o777 });
fs.chownSync(tmp, st.uid, st.gid);
fs.renameSync(tmp, file);
console.log('config: sockets=' + c.sockets.map((s) => s.principal + ':' + s.mode).join(',') + ' policies=' + Object.keys(c.policies).join(',') + ' listen=' + c.upload.listen.host + ':' + c.upload.listen.port + ' projects=' + Object.keys(c.projects || {}).length);
