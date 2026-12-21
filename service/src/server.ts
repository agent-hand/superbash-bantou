// 入口（release の葉）との口。socket ごとに登録された主体として扱う。1 行の JSON を受け、1 行の JSON を返す。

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

export async function listenSockets(sockets, handle) {
  const servers = [];
  for (const s of sockets) {
    try {
      if (!fs.lstatSync(s.path).isSocket()) throw new Error('socket の場所に別の物がある');
      fs.unlinkSync(s.path); // 前の起動の残り
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
    const server = net.createServer((c) => serve(c, s.principal, handle));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(s.path, resolve);
    });
    fs.chmodSync(s.path, s.mode);
    servers.push(server);
  }
  return { close: () => Promise.all(servers.map((sv) => new Promise((r) => sv.close(() => r())))) };
}
