// 常駐サービスの入口。管理設定の場所は環境変数 RELEASE_SERVICE_CONFIG（絶対 path）で受ける。
// 工程の実行系（署名・検証・公開）は R4 以降で登録する。登録が無い間、署名の工程は明示の誤りで止まる。

import { start } from './app.ts';
import { loadConfig } from './config.ts';
import { redactLine } from './redact.ts';

process.umask(0o077);

try {
  const config = loadConfig(process.env.RELEASE_SERVICE_CONFIG ?? '');
  const svc = await start(config);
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
