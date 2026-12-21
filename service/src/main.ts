// 常駐サービスの入口。管理設定の場所は環境変数 RELEASE_SERVICE_CONFIG（絶対 path）で受ける。
// 展開の検査・署名・検証の実行系（executors.ts）と、公開の実行系（publishers.ts。配布先の操作は gh-backend.ts）を登録する。
// 公開は、製品の登録値（distribution.release・distribution.cask）が無ければ明示の誤りで止まる。

import path from 'node:path';

import { start } from './app.ts';
import { createGhBackend } from './gh-backend.ts';
import { createPublishers } from './publishers.ts';
import { loadConfig } from './config.ts';
import { createExecutors } from './executors.ts';
import { redactLine } from './redact.ts';

process.umask(0o077);

try {
  const config = loadConfig(process.env.RELEASE_SERVICE_CONFIG ?? '');
  // 検証の工程が置いた成果物（work/<job>/out/<name>）。名前は台帳の物だけを使い、path の成分は受けない。
  const locate = (ctx, name) => path.join(config.dataDir, 'work', ctx.job.id, 'out', path.basename(name));
  const svc = await start(config, { executors: { ...createExecutors({ config }), ...createPublishers({ backend: createGhBackend(), locate }) } });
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
