// 署名の service（必要時に起動する worker）への受付・照会。入口の起動設定が指す Unix socket に、1 行の JSON を送り、1 行の JSON を受ける。
// 主体は socket で決まる（引数では受けない）。鍵・公開の資格・製品の登録は、この process は読まない。
// worker の起動を待つ間・終わりかけの worker に当たった時は、全体の制限時間の中でやり直す（docs/on-demand-signing.md 4 章）。
// やり直すのは、接続できない時と、応答の 1 行より前に切れた時だけ。応答を 1 行受けたら、拒否でもやり直さない。

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { EXIT } from './errors.ts';
import { writeJson } from './output.ts';

export const SOCKET_ENV = 'RELEASE_SERVICE_SOCKET';
// 全体の制限時間（ms）。入口の起動設定だけで変えられる（MCP の引数からは変えられない）。無い・形が違う時は既定。
export const WAIT_ENV = 'RELEASE_SERVICE_WAIT_MS';
export const PROTOCOL = 1;
const TOTAL_MS = 30_000;
const MIN_TOTAL_MS = 100;
const MAX_TOTAL_MS = 120_000;
const MAX_REPLY = 1024 * 1024;
// やり直しの間隔（ms）。最後の値をくり返す。
const BACKOFF_MS = [50, 100, 200, 400, 800, 1000];
// これより短い残り時間で始めた試行の時間切れは、やり直しの打ち切りとして扱う。
const SHORT_BUDGET_MS = 1000;
// 接続できない・途中で切れた、の code。これ以外（EACCES・ENOTSOCK など）は設定の誤りなので、やり直さない。
const RETRY_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE']);

function unavailable(reason: string) {
  return { ok: false, error_code: 'service-unavailable', error: reason };
}

function failure(message: string, retryable: boolean, timedOut = false): Error {
  return Object.assign(new Error(message), { retryable, timedOut });
}

function totalMs(env: NodeJS.ProcessEnv): number {
  const raw = env[WAIT_ENV];
  if (typeof raw !== 'string' || !/^[0-9]{1,6}$/.test(raw)) return TOTAL_MS;
  const n = Number(raw);
  return n >= MIN_TOTAL_MS && n <= MAX_TOTAL_MS ? n : TOTAL_MS;
}

// socket の場所に socket でない物（通常の file・dir）がある時は設定の誤り。connect の code は OS で違う
// （macOS は ENOTSOCK、Linux は ECONNREFUSED）ので、code だけでは決めず、場所にある物の種類を見る。
// 何も無い時（worker の起動待ち）と、見られない時は、ここでは誤りとしない。
function notSocket(socketPath: string): boolean {
  try {
    return !fs.statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function exchange(socketPath: string, request: unknown, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (fn: (v: any) => void, v: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      fn(v);
    };
    // 1 回の試行の上限は、全体の残り時間（無通信ではなく、試行の全体に掛ける）。
    const timer = setTimeout(() => finish(reject, failure('応答が時間内に無い', false, true)), timeoutMs);
    socket.on('error', (e: any) => finish(reject, failure(`常駐サービスに接続できない（${e?.code || 'error'}）`, RETRY_CODES.has(e?.code) && !notSocket(socketPath))));
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_REPLY) return finish(reject, failure('応答が大きすぎる', false));
      chunks.push(c);
      const all = Buffer.concat(chunks);
      const nl = all.indexOf(0x0a);
      if (nl < 0) return;
      try {
        finish(resolve, JSON.parse(all.subarray(0, nl).toString('utf8')));
      } catch {
        finish(reject, failure('応答が JSON でない', false));
      }
    });
    const cut = () => finish(reject, failure('応答の前に接続が切れた', true));
    socket.on('end', cut);
    socket.on('close', cut);
  });
}

/** 制限時間の中で、接続できない・応答の前に切れた時だけやり直す。応答（1 行の JSON）か、最後の失敗の理由を返す。 */
async function ask(socketPath: string, request: unknown, limitMs: number): Promise<unknown> {
  const deadline = Date.now() + limitMs;
  let last: any = null;
  for (let i = 0; ; i++) {
    const budget = Math.max(1, deadline - Date.now());
    try {
      return await exchange(socketPath, request, budget);
    } catch (e: any) {
      // やり直しの最後の試行が、残りの僅かな時間で切れた時は、時間切れではなく直前の失敗の理由を返す。
      if (e?.timedOut && last && budget <= SHORT_BUDGET_MS) throw last;
      const wait = BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)];
      if (!e?.retryable || deadline - Date.now() <= wait) throw e;
      last = e;
      await sleep(wait);
    }
  }
}

/** サービスへたずね、応答を stdout に出し、終了 code を返す。socket の path は出力に出さない。 */
export async function call(op: string, args: unknown, { env = process.env }: { env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  const socketPath = env[SOCKET_ENV];
  let reply: any;
  if (!socketPath || !path.isAbsolute(socketPath)) {
    reply = unavailable(`入口の設定に ${SOCKET_ENV}（絶対 path）が無い`);
  } else {
    try {
      reply = await ask(socketPath, { v: PROTOCOL, op, args }, totalMs(env));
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
