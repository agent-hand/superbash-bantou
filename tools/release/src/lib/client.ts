// 常駐サービスへの受付・照会。入口の起動設定が指す Unix socket に、1 行の JSON を送り、1 行の JSON を受ける。
// 主体は socket で決まる（引数では受けない）。鍵・公開の資格・製品の登録は、この process は読まない。

import net from 'node:net';
import path from 'node:path';

import { EXIT } from './errors.ts';
import { writeJson } from './output.ts';

export const SOCKET_ENV = 'RELEASE_SERVICE_SOCKET';
export const PROTOCOL = 1;
const TIMEOUT_MS = 30_000;
const MAX_REPLY = 1024 * 1024;

function unavailable(reason: string) {
  return { ok: false, error_code: 'service-unavailable', error: reason };
}

function exchange(socketPath: string, request: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (fn: (v: any) => void, v: unknown) => {
      if (done) return;
      done = true;
      socket.destroy();
      fn(v);
    };
    socket.setTimeout(TIMEOUT_MS, () => finish(reject, new Error('応答が時間内に無い')));
    socket.on('error', (e: any) => finish(reject, new Error(`常駐サービスに接続できない（${e?.code || 'error'}）`)));
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_REPLY) return finish(reject, new Error('応答が大きすぎる'));
      chunks.push(c);
      const all = Buffer.concat(chunks);
      const nl = all.indexOf(0x0a);
      if (nl < 0) return;
      try {
        finish(resolve, JSON.parse(all.subarray(0, nl).toString('utf8')));
      } catch {
        finish(reject, new Error('応答が JSON でない'));
      }
    });
    socket.on('end', () => finish(reject, new Error('応答の前に接続が切れた')));
  });
}

/** サービスへ 1 回たずね、応答を stdout に出し、終了 code を返す。socket の path は出力に出さない。 */
export async function call(op: string, args: unknown, { env = process.env }: { env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  const socketPath = env[SOCKET_ENV];
  let reply: any;
  if (!socketPath || !path.isAbsolute(socketPath)) {
    reply = unavailable(`入口の設定に ${SOCKET_ENV}（絶対 path）が無い`);
  } else {
    try {
      reply = await exchange(socketPath, { v: PROTOCOL, op, args });
    } catch (e: any) {
      reply = unavailable(String(e?.message ?? e));
    }
  }
  if (reply === null || typeof reply !== 'object' || Array.isArray(reply) || typeof reply.ok !== 'boolean') {
    reply = unavailable('応答の形が不正');
  }
  if (!reply.ok && typeof reply.error_code !== 'string') reply = { ...reply, error_code: 'service-unavailable' };
  if (!reply.ok) process.stderr.write(`release: ${reply.error_code}\n`);
  writeJson(reply);
  if (reply.ok) return EXIT.OK;
  return reply.error_code === 'service-unavailable' ? EXIT.ENV : EXIT.FAIL;
}
