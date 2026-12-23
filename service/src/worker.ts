// 署名 worker の process としての振る舞い。常駐（従来どおり）と、要求時起動（launchd の socket activation）の両方を受ける。
// どちらで動くかは管理設定の activation で決まる（無ければ常駐）。
// 要求時起動: 起動元（service/activation/release-activate）が、launchd の待ち受けている socket を fd のまま渡す（環境変数 RELEASE_SERVICE_LISTEN_FDS、1 行に「fd:path」）。
//   - 要求の側から受け取る物は、socket 越しの 1 行の JSON だけ。引数・環境変数・実行する物の場所は、root の持ち物の plist だけで決まる。
//   - fd と path の対応は起動元が getsockname で作る。worker の側には fd から path を得る手段が無いので、この環境変数は管理設定の場所（RELEASE_SERVICE_CONFIG）と同じ信頼の範囲に置く。
//   - 仕事（待ち・実行中のジョブ、処理中の要求、進行中の HTTP、未消費で期限内の受け渡し）が無くなって idle の猶予が過ぎたら、自分で終わる（終了 0）。
//   - 終わった後の要求は、launchd が持ったままの socket に溜まり、次の起動で受ける。
//   - 起動できない時は、溜まっている要求へ service-unavailable を返してから終了 4（黙って待たせない）。

import fs from 'node:fs';
import net from 'node:net';

import { start } from './app.ts';
import { loadConfig } from './config.ts';
import { redactLine } from './redact.ts';

export const FDS_ENV = 'RELEASE_SERVICE_LISTEN_FDS';
/** idle の猶予を ms で上書きする（検証用。普段は管理設定の activation.idleGraceSeconds）。 */
export const GRACE_ENV = 'RELEASE_SERVICE_IDLE_GRACE_MS';
const STOP_GRACE_MS = 5_000;
const REFUSE_QUIET_MS = 300;
const REFUSE_MAX_MS = 3_000;
const REFUSE_FLUSH_MS = 250;
const REFUSAL = JSON.stringify({ ok: false, error_code: 'service-unavailable', error: '署名 worker を起動できない' }) + '\n';

/** 「fd:path」の行の並びを Map<path, fd> にする。無ければ null。 */
export function parseActivation(value) {
  if (value === undefined || value === '') return null;
  const map = new Map();
  const seen = new Set();
  for (const line of String(value).split('\n')) {
    const m = /^(\d{1,5}):(\/.+)$/.exec(line);
    const fd = m ? Number(m[1]) : -1;
    if (!m || fd < 3 || seen.has(fd) || map.has(m[2])) throw new Error('起動元が渡した socket の一覧が不正');
    seen.add(fd);
    map.set(m[2], fd);
  }
  return map;
}

/**
 * 誤りを返す先の fd。一覧が不正で parseActivation が通らない時も、読めた行の socket には返す（黙って待たせない）。
 * 主体は付けない（返すのは決まった誤りの 1 行だけ）。
 */
export function refusableFds(value) {
  const fds = new Set();
  if (value === undefined || value === '') return fds;
  for (const line of String(value).split('\n')) {
    const m = /^(\d{1,5}):/.exec(line);
    const fd = m ? Number(m[1]) : -1;
    if (fd < 3) continue;
    try {
      if (fs.fstatSync(fd).isSocket()) fds.add(fd);
    } catch {
      // 開いていない fd
    }
  }
  return fds;
}

/**
 * idle の猶予（ms）。activation は管理設定の activation（無ければ null = 常駐）。
 * 常駐では null（自分からは止まらない）で、上書きも指定できない（止まった後に起こす物が無い）。
 */
export function parseGrace(value, activation) {
  const given = !(value === undefined || value === '');
  if (!activation) {
    if (given) throw new Error(`${GRACE_ENV} は要求時起動の時だけ指定できる`);
    return null;
  }
  if (!given) return activation.idleGraceSeconds * 1000;
  const n = /^\d{1,7}$/.test(value) ? Number(value) : NaN;
  if (!(n >= 100 && n <= 3_600_000)) throw new Error(`${GRACE_ENV} が不正`);
  return n;
}

/** 自分の版（package の version）。読めなければ「不明」。 */
export function ownVersion() {
  try {
    const v = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
    return typeof v === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(v) ? v : '不明';
  } catch {
    return '不明';
  }
}

/**
 * 起動できなかった時、溜まっている要求へ明示の誤りを返す。要求を 1 行読んでから返す（読まずに閉じると相手に届かない事がある）。
 * fds: 返す先の fd。held: 既に待ち受けている server（Map<fd, net.Server>）。閉じると fd も閉じるので、閉じずに引き継ぐ。
 */
function refuse(fds, held = new Map()) {
  return new Promise((resolve) => {
    const servers = [];
    let open = 0;
    let over = false;
    let quiet = null;
    const finish = () => {
      if (over) return;
      over = true;
      clearTimeout(quiet);
      clearTimeout(cap);
      let left = servers.length;
      if (left === 0) return resolve();
      for (const sv of servers) sv.close(() => (--left === 0 ? resolve() : undefined));
    };
    const arm = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => (open === 0 ? finish() : arm()), REFUSE_QUIET_MS);
    };
    const conns = new Map(); // 接続 → 誤りを返す関数
    // 上限。まだ返していない相手へ返し、届くのを少し待ってから、閉じない相手を切って終わる（返す前に終了しない）。
    const cap = setTimeout(() => {
      for (const say of conns.values()) say();
      setTimeout(() => {
        for (const c of conns.keys()) c.destroy();
        finish();
      }, REFUSE_FLUSH_MS);
    }, REFUSE_MAX_MS);
    const onConn = (c) => {
      open++;
      arm();
      let sent = false;
      const say = () => {
        if (sent) return;
        sent = true;
        c.end(REFUSAL);
      };
      conns.set(c, say);
      c.setTimeout(1000, say);
      c.on('data', say);
      c.on('error', () => {});
      c.on('close', () => {
        open--;
        conns.delete(c);
      });
    };
    for (const fd of new Set([...fds, ...held.keys()])) {
      let sv = held.get(fd);
      if (sv) {
        // 待ち受け済み。要求を処理する側の口を外し、誤りを返す口に替える。
        sv.removeAllListeners('connection');
        sv.on('connection', onConn);
        sv.on('error', () => {});
        servers.push(sv);
        continue;
      }
      sv = net.createServer(onConn);
      sv.on('error', () => {});
      try {
        sv.listen({ fd });
        servers.push(sv);
      } catch {
        // 既に閉じた fd。返せないので、そのまま終わる
      }
    }
    arm();
  });
}

/** executors: (config) => 工程の実行系。 */
export async function runWorker({ env = process.env, executors = () => ({}) } = {}) {
  process.umask(0o077);
  const log = (s) => process.stderr.write(`release-service: ${redactLine(s)}\n`);
  log(`版 ${ownVersion()}`);
  try {
    const activation = parseActivation(env[FDS_ENV]);
    const config = loadConfig(env.RELEASE_SERVICE_CONFIG ?? '');
    // 起動の形は管理設定で決める。起動元と食い違う時は、黙って片方に合わせない。
    if (config.activation && !activation) throw new Error('管理設定は要求時起動だが、起動元から socket を受け取っていない');
    if (!config.activation && activation) throw new Error('起動元から socket を受け取ったが、管理設定に activation が無い');
    const graceMs = parseGrace(env[GRACE_ENV], config.activation);
    let svc = null;
    let closing = false;
    const shutdown = (why) => {
      if (closing || !svc) return;
      closing = true;
      log(`止める（${why}）`);
      svc.close().then(
        () => process.exit(0),
        (e) => {
          // 後始末の失敗は 0 で隠さない。
          log(`後始末に失敗した（${e && e.message}）`);
          process.exit(1);
        },
      );
    };
    svc = await start(config, { executors: executors(config), activation, stopGraceMs: STOP_GRACE_MS, idle: graceMs === null ? null : { graceMs, onIdle: () => shutdown('idle') } });
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    log(activation ? '起動した（要求時起動）' : '起動した');
  } catch (e) {
    log(e && e.message);
    // ほかの worker が動いている時は、その worker の要求を横取りしない。
    if (!(e && e.code === 'worker-running')) {
      const held = e && e.held instanceof Map ? e.held : new Map();
      const fds = refusableFds(env[FDS_ENV]);
      if (fds.size > 0 || held.size > 0) await refuse(fds, held);
    }
    process.exit(4);
  }
}
