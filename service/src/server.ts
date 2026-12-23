// 入口（release の葉）との口。socket ごとに登録された主体として扱う。1 行の JSON を受け、1 行の JSON を返す。
// 待ち受けは 2 通り。(1) 自分で socket を作る（常駐）。(2) 起動元（launchd）が待ち受けている socket を fd で受け取る（要求時起動）。
// (2) では socket の file を作らず・消さず・mode も変えない。主体は、登録した path と受け取った socket の path の一致だけで決める。

import fs from 'node:fs';
import net from 'node:net';

const MAX_REQUEST = 64 * 1024;
const TIMEOUT_MS = 10_000;

function serve(conn, principal, handle) {
  const chunks = [];
  let size = 0;
  let done = false;
  const reply = (value) => {
    if (done) return;
    done = true;
    conn.end(JSON.stringify(value) + '\n');
  };
  const invalid = () => reply({ ok: false, error_code: 'invalid-request', error: '要求の形が不正' });
  conn.setTimeout(TIMEOUT_MS, () => conn.destroy());
  conn.on('error', () => {});
  conn.on('data', (c) => {
    if (done) return;
    size += c.length;
    if (size > MAX_REQUEST) return invalid();
    chunks.push(c);
    const all = Buffer.concat(chunks);
    const nl = all.indexOf(0x0a);
    if (nl < 0) return;
    let req;
    try {
      req = JSON.parse(all.subarray(0, nl).toString('utf8'));
    } catch {
      return invalid();
    }
    reply(handle(principal, req));
  });
}

/** 起動元から受け取った socket（path → fd）が、登録した socket と過不足なく合うかを、待ち受ける前に確かめる。 */
function checkActivation(sockets, activation) {
  const want = new Set(sockets.map((s) => s.path));
  for (const p of activation.keys()) if (!want.has(p)) throw new Error('起動元が渡した socket に、登録の無い物がある');
  for (const s of sockets) {
    if (typeof s.principal !== 'string') throw new Error('要求時起動では、主体の無い socket を受けない');
    if (!activation.has(s.path)) throw new Error('登録した socket が、起動元から渡されていない');
    if (!fs.fstatSync(activation.get(s.path)).isSocket()) throw new Error('起動元が渡した物が socket でない');
    const st = fs.lstatSync(s.path);
    if (!st.isSocket()) throw new Error('socket の場所に別の物がある');
    if ((st.mode & 0o777) !== s.mode) throw new Error('socket の mode が登録と違う');
  }
}

/**
 * activation: null（自分で作る）か Map<path, fd>（起動元が待ち受けている socket）。
 * onActivity: 接続の開始と終了のたびに呼ぶ（静かになった時刻を外で測るため）。
 * 戻り: { activity(): { inflight }, close() }。inflight は処理中の要求（開いている接続）の数。
 */
export async function listenSockets(sockets, handle, { activation = null, onActivity = () => {} } = {}) {
  if (activation) checkActivation(sockets, activation);
  const servers = [];
  // 要求時起動で待ち受けた物（fd → server）。起動に失敗した時、閉じずに誤りを返す口へ引き継ぐ。
  const held = new Map();
  let inflight = 0;
  try {
    for (const s of sockets) {
      if (!activation) {
        try {
          if (!fs.lstatSync(s.path).isSocket()) throw new Error('socket の場所に別の物がある');
          fs.unlinkSync(s.path); // 前の起動の残り
        } catch (e) {
          if (!e || e.code !== 'ENOENT') throw e;
        }
      }
      const server = net.createServer((c) => {
        inflight++;
        onActivity();
        c.once('close', () => {
          inflight--;
          onActivity();
        });
        serve(c, s.principal, handle);
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        if (activation) server.listen({ fd: activation.get(s.path) }, resolve);
        else server.listen(s.path, resolve);
      });
      servers.push(server);
      if (activation) held.set(activation.get(s.path), server);
      if (!activation) fs.chmodSync(s.path, s.mode);
    }
  } catch (e) {
    // 要求時起動では閉じない（閉じると fd も閉じ、溜まっている要求へ誤りを返せなくなる）。待ち受け済みの物を誤りに付けて返す。
    if (activation && e && typeof e === 'object') e.held = held;
    else for (const sv of servers) sv.close();
    throw e;
  }
  return {
    held,
    activity: () => ({ inflight }),
    close: () => Promise.all(servers.map((sv) => new Promise((r) => sv.close(() => r())))),
  };
}
