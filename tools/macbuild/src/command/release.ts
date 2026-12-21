import { defineCommand } from 'citty';
import { valuesOf } from '../lib/argv.ts';
import { writeJson } from '../lib/output.ts';
import { releaseArtifact } from '../lib/release.ts';

export const args = {
  repo: { type: 'string', description: "GitHub の owner/name（必須）" },
  tag: { type: 'string', description: "release の tag（必須。- で始めない）" },
  title: { type: 'string', description: "release の題。省略時は tag" },
  notesFile: { type: 'string', description: "release の本文の file の path。省略時は空" },
  target: { type: 'string', description: "tag が無い時にその tag を作る branch か commit。省略時は repo の既定" },
  draft: { type: 'boolean', description: "下書きの release にする" },
  prerelease: { type: 'boolean', description: "prerelease にする" },
  entitlements: { type: 'string', description: "外側の app に付ける entitlements の plist の path。中の code には付けない" },
  timestamp: { type: 'boolean', default: true, description: "identity の署名に timestamp を付けない（offline で署名する時）。ad-hoc では元から付けない" },
  maxBytes: { type: 'string', description: "取得と展開後の大きさの上限（byte）。既定は 4 GiB" },
  source: { type: 'positional', required: true, description: "upload のキー、または既に持つ http/https の成果物 zip の URL。ローカル path・URL の userinfo・query・fragment は使えない" },
} as const;

export const release = defineCommand({
  meta: { name: 'release', description: "app の zip を確保し、中の code を深い順に host の identity（無ければ ad-hoc）で署名・検証して GitHub release を実際に作る。upload 経由では、POST の受信・検査成功を確認してから、TTL 内に同じ host・実行ユーザーで呼ぶ。MCP 呼び出し例: {\"action\":\"execute\",\"name\":\"macbuild release\",\"args\":{\"source\":\"<upload-keyの短いキー>\",\"repo\":\"<owner/name>\",\"tag\":\"<確認済みのtag>\"},\"run_in_background\":true}。source は args 内の必須 positional。upload URL や URL の token ではなく短いキーを渡し、受信済み zip をローカルで参照する。upload URL から GET し直さない。不明・未受信・期限切れのキーは待たずに失敗する。既に持つ http/https の成果物 zip URL を source に渡す用途もある。identity と GitHub 認証は host の設定と gh を使い、秘密値を要求・表示しない。macbuild sign は外側だけを署名する別用途であり、この葉の代用にしない。起動応答の id を同じ接続先の superbash-command の action=read_background・job_id に渡し、next_offset で出力を読み進める。起動成功だけで署名・公開成功としない。終了と未読出力の読み切りを確認し、exit_code と終了時 JSON の ok・verified・release を確認する。release URL は gh が返した値だけを使い、組み立てない。公開前に repo・tag と既存 release を確認し、不明なら質問する。既存 release は上書きしない。公開の失敗や応答の途絶後に再試行する前は既存 release・asset の状態を確認する。gh の失敗でも署名済み zip は asset の path に残す。公証・staple はしないため、公証済み配布物として扱わない。" },
  args,
  async run({ args: parsed }) {
    const { exitCode, result } = await releaseArtifact(valuesOf(args, parsed));
    if (!result.ok) process.stderr.write(`macbuild: ${result.error}\n`);
    writeJson(result);
    process.exitCode = exitCode;
  },
});
