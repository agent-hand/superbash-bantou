import { defineCommand } from 'citty';
import { valuesOf } from '../lib/argv.ts';
import { call } from '../lib/client.ts';
import { checkPrepareUpload } from '../lib/validate.ts';

export const args = {
  project: { type: 'string', description: "製品の ID（英小文字・数字・-）。未登録の製品は、入口の主体の固定の署名ポリシーがある時だけ受ける（verify だけ）。必須" },
  version: { type: 'string', description: "製品の版（英数字と . + -、先頭は英数字）。必須" },
  kind: { type: 'string', description: "app-archive・cli-archive・source-archive のどれか。必須" },
  bytes: { type: 'string', description: "送る file の大きさ（byte。正の整数）。必須" },
  sha256: { type: 'string', description: "送る file の SHA-256（hex 64 文字、小文字）。必須" },
} as const;

export const prepareUpload = defineCommand({
  meta: { name: "prepare-upload", description: "Git なしの入力（成果物・source の archive）の受け渡し口を 1 つ発行する。返る upload の method・url・headers のとおりに、呼ぶ側が file を HTTP で 1 回だけ送る（MCP の引数や出力に file の中身を載せない）。url は期限つき・書き込み専用の秘密で、会話・報告・Issue に転載しない。サービスは受けた物の大きさと SHA-256 を計算し直し、宣言と合った時だけ upload_id を確定する。その後 release submit の uploadId に upload_id を渡す。" },
  args,
  async run({ args: parsed }) {
    process.exitCode = await call("prepare-upload", checkPrepareUpload(valuesOf(args, parsed)));
  },
});
