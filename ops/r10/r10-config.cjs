// agent-hand/superbash#10: 管理設定へ LAN 用の socket・固定ポリシー・受け渡し口の待ち受けを足す（mac200 の上で root で実行）。
// 使い方: node r10-config.cjs <config.json> <params.json>
// 戻すのはこの script ではなく、控えの config.json を置き戻す（r10-lan.sh rollback）。
const fs = require('fs');
const [file, paramsFile] = process.argv.slice(2);
if (!file || !paramsFile) throw new Error('usage: r10-config.cjs <config.json> <params.json>');
const c = JSON.parse(fs.readFileSync(file, 'utf8'));
const st = fs.statSync(file);
const p = JSON.parse(fs.readFileSync(paramsFile, 'utf8'));
for (const k of ['socketPath', 'principal', 'policy', 'listenHost', 'publicBase']) if (p[k] === undefined) throw new Error('params に無い: ' + k);
for (const k of ['grants', 'distribution']) if (p.policy[k] !== undefined) throw new Error('policy に書けない: ' + k);
if (p.policy.output && p.policy.output.updater !== undefined) throw new Error('policy に書けない: output.updater');
if (typeof p.listenHost !== 'string' || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(p.listenHost) || p.listenHost === '0.0.0.0') throw new Error('listenHost は LAN の interface の IPv4 を 1 つ書く（0.0.0.0 と空は不可）');
if ((p.socketMode || '600') !== '600') throw new Error('socketMode は 600 だけ');
if (typeof p.socketPath !== 'string' || !/^\/var\/db\/superbash-release\/run\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.sock$/.test(p.socketPath) || p.socketPath.includes('..') || p.socketPath.endsWith('/remote.sock')) throw new Error('socketPath は run/ 直下の <名前>.sock だけ（.. と remote.sock は不可）');
if (new URL(p.publicBase).protocol !== 'https:') throw new Error('publicBase は https だけ');
if ((c.sockets || []).some((s) => s.principal === p.principal && s.path !== p.socketPath)) throw new Error('同じ主体の socket が既にある: ' + p.principal);
c.sockets = (c.sockets || []).filter((s) => s.path !== p.socketPath);
c.sockets.push({ path: p.socketPath, principal: p.principal, mode: p.socketMode || '600' });
c.policies = { ...(c.policies || {}), [p.principal]: p.policy };
c.upload = { ...(c.upload || {}), listen: { ...((c.upload || {}).listen || {}), host: p.listenHost }, publicBase: p.publicBase };
if (p.tls) c.upload.tls = p.tls;
const tmp = file + '.r10-tmp';
fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + '\n', { mode: st.mode & 0o777 });
fs.chownSync(tmp, st.uid, st.gid);
fs.renameSync(tmp, file);
console.log('config: sockets=' + c.sockets.map((s) => s.principal).join(',') + ' policies=' + Object.keys(c.policies).join(',') + ' listen=' + c.upload.listen.host + ':' + c.upload.listen.port + ' projects=' + Object.keys(c.projects || {}).length);
