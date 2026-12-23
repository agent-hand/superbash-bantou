// release: 認可済みのリリースの受付と照会の窓口の定義。読み込んでも走らない（実行は cli.ts）。
import { defineCommand } from 'citty';
import { help } from './command/help.ts';
import { prepareDownload } from './command/prepare-download.ts';
import { prepareUpload } from './command/prepare-upload.ts';
import { submit } from './command/submit.ts';
import { status } from './command/status.ts';

// 1 段目の key は argv の頭の語（release は上の要素に spec.subcommand が無いので、葉の名前）と、必須の help。
export const main = defineCommand({
  meta: {
    name: 'release',
    version: "0.10.0-rc.1",
    description:
      "認可済みのリリースの受付と照会の窓口。常駐サービスへ頼むだけで、この command 自身は build・署名・公開をしない。署名方式・entitlements・配布先は製品の登録で決まり、引数では受けない。鍵・公開の資格・非公開の配布先は出力に出さない。",
  },
  subCommands: { help, "prepare-upload": prepareUpload, submit, status, "prepare-download": prepareDownload },
});
