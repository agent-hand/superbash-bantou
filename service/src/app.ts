// 常駐サービスの組み立て。読み込んでも走らない（起動は main.ts）。

import fs from 'node:fs';
import path from 'node:path';

import { createCore } from './core.ts';
import { startReceiver } from './receiver.ts';
import { createRunner } from './runner.ts';
import { listenSockets } from './server.ts';
import { openStore } from './store.ts';

export async function start(config, { executors = {}, now = () => new Date() } = {}) {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = openStore(path.join(config.dataDir, 'ledger.sqlite'), { now });
  const runner = createRunner({ config, store, executors });
  const core = createCore({ config, store, now, wake: () => runner.wake() });
  const receiver = await startReceiver({ config, store, now });
  const sockets = await listenSockets(config.sockets, (principal, req) => core.handle(principal, req));
  runner.recover();
  runner.wake();
  return {
    core,
    runner,
    store,
    uploadPort: receiver.port,
    async close() {
      await sockets.close();
      await receiver.close();
      runner.stop();
      store.close();
    },
  };
}
