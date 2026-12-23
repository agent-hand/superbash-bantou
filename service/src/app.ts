// サービスの組み立て。読み込んでも走らない（起動は main.ts → worker.ts）。
// 同じ台帳で動く worker は 1 つだけ（lock）。idle を渡すと、仕事が無くなって graceMs 経った時に onIdle を 1 回呼ぶ。
// 止めてよいかは、契約（docs/on-demand-signing.md 3 章）の 3 つの activity() で決める:
//   runner.activity() → { busy }、sockets.activity() → { inflight }、receiver.activity() → { inflight, leaseUntil }。

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { createCore } from './core.ts';
import { startReceiver } from './receiver.ts';
import { stamp } from './redact.ts';
import { createRunner } from './runner.ts';
import { listenSockets } from './server.ts';
import { acquireWorkerLock, openStore } from './store.ts';

/** 止めてはいけない理由が 1 つでもあるか。a は start() の戻り値の activity() の形。 */
export function isBusy(a) {
  return a.busy === true || a.requests > 0 || a.inflight > 0 || a.leaseUntil !== null;
}

/**
 * activation: 起動元が待ち受けている socket（Map<path, fd>）。無ければ自分で socket を作る。
 * idle: { graceMs, onIdle }。無ければ自分からは止まらない。
 * stopGraceMs: close の時、中断した工程の後始末（keychain の施錠など）を待つ上限。
 */
export async function start(config, { executors = {}, now = () => new Date(), activation = null, idle = null, stopGraceMs = 0 } = {}) {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  // 受け渡し口の作業 dir の掃除や socket の付け替えより前に取る（二重に起動した側は、何も触らずに止まる）。
  const lock = acquireWorkerLock(path.join(config.dataDir, 'worker.lock'));
  let store = null;
  let runner = null;
  let receiver = null;
  let sockets = null;
  let quietSince = performance.now();
  const touch = () => {
    quietSince = performance.now();
  };
  try {
    store = openStore(path.join(config.dataDir, 'ledger.sqlite'), { now });
    runner = createRunner({ config, store, executors });
    const core = createCore({ config, store, now, wake: () => runner.wake() });
    receiver = await startReceiver({ config, store, now, onActivity: touch });
    sockets = await listenSockets(config.sockets, (principal, req) => core.handle(principal, req), { activation, onActivity: touch });
    runner.recover();
    runner.wake();

    /** 受け渡し口の生存の理由。receiver.activity()（契約の I/F）を使う。まだ無い receiver では、台帳から同じ物を出す。 */
    const transfer = () => {
      if (typeof receiver.activity === 'function') {
        const t = receiver.activity();
        if (!t || !Number.isSafeInteger(t.inflight) || t.inflight < 0 || !(t.leaseUntil === null || typeof t.leaseUntil === 'string')) throw new Error('receiver.activity() の形が不正');
        return { inflight: t.inflight, leaseUntil: t.leaseUntil };
      }
      const s = store.activity(stamp(now()));
      return { inflight: s.receiving + s.serving, leaseUntil: s.leaseUntil };
    };

    /** 止めてよいかの材料。busy: 待ち・実行中のジョブ。requests: 処理中の socket の要求。inflight: 進行中の HTTP。leaseUntil: 未消費で期限内の受け渡しの最も遅い期限。 */
    const activity = () => ({ busy: runner.activity().busy, requests: sockets.activity().inflight, ...transfer() });

    let closed = false;
    let tick = null;
    if (idle) {
      const everyMs = Math.max(20, Math.min(1000, Math.floor(idle.graceMs / 4)));
      let sawBusy = false;
      tick = setInterval(() => {
        if (closed) return;
        let a;
        try {
          a = activity();
        } catch {
          return touch(); // 読めない時は止めない
        }
        if (isBusy(a)) {
          sawBusy = true;
          return touch();
        }
        // busy の後で初めて静かだと見た時刻から測り直す（busy が終わった正確な時刻は分からないので、遅い側へ倒す）。
        if (sawBusy) {
          sawBusy = false;
          return touch();
        }
        // socket の接続と HTTP の要求は、開始と終了で測り直している。判定と判定の間に始まって終わった job・lease は見えないので、間隔 1 つ分を足して待つ。
        if (performance.now() - quietSince < idle.graceMs + everyMs) return;
        clearInterval(tick);
        tick = null;
        idle.onIdle(a); // 同じ tick の中で close まで進める事（間に要求を受けない）
      }, everyMs);
    }

    return {
      core,
      runner,
      store,
      activity,
      uploadPort: receiver.port,
      async close() {
        if (closed) return;
        closed = true;
        if (tick) clearInterval(tick);
        // 2 つの口の受け付けを同じ tick で止める（片方が閉じるのを待つ間に、もう片方で新しい転送を始めさせない）。
        await Promise.all([sockets.close(), receiver.close()]);
        runner.stop();
        if (stopGraceMs > 0) {
          let timer;
          await Promise.race([runner.idle(), new Promise((r) => (timer = setTimeout(r, stopGraceMs)))]);
          clearTimeout(timer);
        }
        store.close();
        lock.release();
      },
    };
  } catch (e) {
    try {
      // 要求時起動では待ち受けを閉じず、誤りに付けて返す（worker.ts が、溜まっている要求へ誤りを返すのに使う）。
      if (sockets && activation && e && typeof e === 'object') e.held = sockets.held;
      else if (sockets) await sockets.close();
      if (receiver) await receiver.close();
      if (runner) runner.stop();
      if (store) store.close();
    } catch {
      // 元の誤りを返す
    }
    lock.release();
    throw e;
  }
}
