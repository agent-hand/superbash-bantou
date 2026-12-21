import { defineCommand } from 'citty';
import { valuesOf } from '../lib/argv.ts';
import { writeJson } from '../lib/output.ts';
import { uploadArtifact } from '../lib/upload.ts';

export const args = {
  listen: { type: 'string', description: "HTTP の listen（host:port。IPv6 は [host]:port）。port=0 は空き port。既定は 127.0.0.1:0 で、別の機械からは直接届かない。リモートから送る場合は送信元から到達できるアドレスを確認して指定する。0.0.0.0 または :: では advertise も必須" },
  advertise: { type: 'string', description: "URL に出す host。wildcard の listen では必須" },
  ttl: { type: 'string', description: "受け口と保存物の寿命（秒）。既定は 3600" },
  maxBytes: { type: 'string', description: "受信と展開後の大きさの上限（byte）。既定は 4 GiB" },
} as const;

export const upload = defineCommand({
  meta: { name: 'upload', description: "リモートで作った app の zip を、この host で署名・GitHub 公開するための受け口。呼ぶ MCP ツールは superbash-command。起動例: {\"action\":\"execute\",\"name\":\"macbuild upload\",\"args\":{\"listen\":\"<送信元から到達できるhost>:0\"},\"run_in_background\":true}。listen の host は確認済みのアドレスに置き換え、推測しない。起動応答の id を使い、同じ接続先の superbash-command に {\"action\":\"read_background\",\"job_id\":\"<起動応答のid>\",\"offset\":0,\"max_bytes\":16384} を渡す。read_background は独立したツールではない。開始直後の output（stdout/stderr 混合）から macbuild: upload: <url> と macbuild: upload-key: <key> の2行を取得する。まだ無ければ next_offset を次の offset にして再取得し、分割された行を結合する。upload は受信後も TTL まで動くため、終了や終了時の stdout JSON を待ってはいけない。送信元から、その URL に app の zip を POST し、HTTP 応答で受信・検査の成功を確認する。その後、TTL 内に macbuild release の args.source に短いキーを渡す。URL は POST 専用であり GET には使えない。短いキーと URL の認証 token は別物。token を含む URL は送信にだけ使い、報告やログに転載しない。TTL で受け口を閉じ、保存物とキーを削除する。TLS は提供しないため、信頼できる経路で使う。firewall や常駐設定を変更しない。" },
  args,
  async run({ args: parsed }) {
    const { exitCode, result } = await uploadArtifact(valuesOf(args, parsed));
    if (!result.ok) process.stderr.write(`macbuild: ${result.error}\n`);
    writeJson(result);
    process.exitCode = exitCode;
  },
});
