import { defineCommand } from 'citty';
import { valuesOf } from '../lib/argv.ts';
import { call } from '../lib/client.ts';
import { checkPrepareDownload } from '../lib/validate.ts';

export const args = {
  jobId: { type: 'string', description: "release submit が返した job_id。必須" },
  name: { type: 'string', description: "release status の artifacts にある成果物の名前。成果物が 1 つの時は省ける" },
} as const;

export const prepareDownload = defineCommand({
  meta: { name: "prepare-download", description: "署名済み成果物の取得口を 1 つ発行する。完了（succeeded）した自分のジョブの、release status の artifacts にある物だけ。返る download の method・url のとおりに、呼ぶ側が HTTP で 1 回だけ取得し、取得した file の大きさと SHA-256 を、返った artifact の bytes・sha256 と照合する（合わない物は使わない）。url は期限つき・1 回限りの秘密で、会話・報告・Issue に転載しない。転送が途中で切れた時・期限が切れた時は、この command を呼び直して新しい url を得る（古い url は使えなくなる）。MCP の引数や出力に file の中身は載せない。ほかの主体のジョブの成果物は取得できない。" },
  args,
  async run({ args: parsed }) {
    process.exitCode = await call("prepare-download", checkPrepareDownload(valuesOf(args, parsed)));
  },
});
