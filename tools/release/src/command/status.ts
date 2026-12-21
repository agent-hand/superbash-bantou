import { defineCommand } from 'citty';
import { valuesOf } from '../lib/argv.ts';
import { call } from '../lib/client.ts';
import { checkStatus } from '../lib/validate.ts';

export const args = {
  jobId: { type: 'string', description: "release submit が返した job_id。必須" },
} as const;

export const status = defineCommand({
  meta: { name: "status", description: "ジョブの状態を読む。state は queued・validating・building・signing・verifying・publishing・published・succeeded・failed。succeeded だけが完了（publish では Cask の反映と公開物の取り直しの照合まで済んだ時）。failed の時は stage・error_code・blocker（止まった工程と、再開できるか）を見て、直してから同じ release submit を呼び直す。機械は error_code を読む（error は伏せ字済みの 1 行）。ほかの主体のジョブは見えない。" },
  args,
  async run({ args: parsed }) {
    process.exitCode = await call("status", checkStatus(valuesOf(args, parsed)));
  },
});
