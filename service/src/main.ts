// 常駐サービスの入口。管理設定の場所は環境変数 RELEASE_SERVICE_CONFIG（絶対 path）で受ける。
// 展開の検査・署名・検証の実行系を登録する（executors.ts）。公開の実行系は未登録で、公開の工程は明示の誤りで止まる。

import { start } from './app.ts';
import { loadConfig } from './config.ts';
import { createExecutors } from './executors.ts';
import { redactLine } from './redact.ts';

process.umask(0o077);

try {
  const config = loadConfig(process.env.RELEASE_SERVICE_CONFIG ?? '');
  const svc = await start(config, { executors: createExecutors({ config }) });
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    svc.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stderr.write('release-service: 起動した\n');
} catch (e) {
  process.stderr.write(`release-service: ${redactLine(e && e.message)}\n`);
  process.exit(4);
}
