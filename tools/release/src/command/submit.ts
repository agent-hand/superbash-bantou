import { defineCommand } from 'citty';
import { valuesOf } from '../lib/argv.ts';
import { call } from '../lib/client.ts';
import { checkSubmit } from '../lib/validate.ts';

export const args = {
  project: { type: 'string', description: "製品の ID（英小文字・数字・-）。未登録の製品は、入口の主体の固定の署名ポリシーがある時だけ受ける（verify だけ）。必須" },
  version: { type: 'string', description: "製品の版（英数字と . + -、先頭は英数字）。必須" },
  mode: { type: 'string', description: "verify（署名と検証まで）か publish（登録済みの配布先へ出す）。必須" },
  uploadId: { type: 'string', description: "release prepare-upload が返し、送信で確定した upload_id。commit とどちらか 1 つ" },
  commit: { type: 'string', description: "登録済みの repo の完全な commit ID（hex 40 文字、小文字）。uploadId とどちらか 1 つ" },
} as const;

export const submit = defineCommand({
  meta: { name: "submit", description: "リリースのジョブを受け付けて、すぐ返る（署名・公開の完了は待たない）。mode は verify（署名と検証まで。外へ出さない）か publish（登録済みの配布先へ出す。実際に公開される）。入力は uploadId（release prepare-upload で確定した受付）か commit（登録済みの repo の完全な commit ID）のどちらか 1 つ。同じ製品・版・mode・入力の再呼び出しは同じ job_id を返し、失敗したジョブなら済んでいない工程だけを続ける（二重に公開しない）。publish は同じ入力の verify の合格と公開の権限が要る。受付の成功は署名・公開の成功ではない。結果は release status で読む。" },
  args,
  async run({ args: parsed }) {
    process.exitCode = await call("submit", checkSubmit(valuesOf(args, parsed)));
  },
});
