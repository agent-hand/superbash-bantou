// 署名 worker の入口。管理設定の場所は環境変数 RELEASE_SERVICE_CONFIG（絶対 path）で受ける。
// 展開の検査・署名・検証の実行系（executors.ts）と、公開の実行系（publishers.ts。配布先の操作は gh-backend.ts）を登録する。
// 公開は、製品の登録値（distribution.release・distribution.cask）が無ければ明示の誤りで止まる。
// 起動の形（常駐・要求時起動）と止まり方は worker.ts。

import path from 'node:path';

import { createGhBackend } from './gh-backend.ts';
import { createPublishers } from './publishers.ts';
import { createExecutors } from './executors.ts';
import { runWorker } from './worker.ts';

await runWorker({
  executors: (config) => {
    // 検証の工程が置いた成果物（work/<job>/out/<name>）。名前は台帳の物だけを使い、path の成分は受けない。
    const locate = (ctx, name) => path.join(config.dataDir, 'work', ctx.job.id, 'out', path.basename(name));
    return { ...createExecutors({ config }), ...createPublishers({ backend: createGhBackend(), locate }) };
  },
});
