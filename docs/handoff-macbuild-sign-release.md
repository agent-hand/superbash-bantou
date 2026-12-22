# handoff: macbuild の署名リリース（一時 URL とキー）

日付: 2026-12-06。実装する。版は 0.7.0。作業ツリーは `superbash-bantou/`。開始時の `main` は `origin/main` の `5e81270` で、未追跡の `docs/` があった。

`docs/macbuild-sign-release.md` と違う動きをしない。この handoff とその文書が食い違ったら、文書が正。手順は文書の「実装前に固定した手順」に固定した。それ以外を code で足さない。

## 今回更新した決め

- 一時 URL を発行する方式で進める。zip をコマンドへ直接渡す案は今回は採らない。
- `upload` は URL と短いキーを発行する。リモートは URL へ zip を POST する。
- `release <key>` は、mac200 に保存済みの zip をローカルで参照する。同じ mac200 へ HTTP で取り直さない。upload の URL に GET の受け口は作らない。
- URL の末尾の token は 32 byte の乱数の hex のまま。短いキーとは別物。キーは HTTP の認証には使わない。
- 呼ぶ側が元から持つ http/https の成果物 URL を `release` に渡す用途は残す。

## 読む順

1. `docs/macbuild-sign-release.md`（決めの全文）
2. この handoff
3. 写す先: `tools/macbuild/src/lib/sign.ts`、`codesign.ts`、`config.ts`、`secrets.ts`、`proc.ts`、`errors.ts`、`module.ts`、`main.ts`
4. flag の綴り: `.manifest/toolconfig.json` の `github release create`。`tools/publish/src/command/github/release/create.ts` の args は key だけ。flag 文字列は manifest が正で、この handoff では発明しない。
5. リリースの呼び方: `tools/publish/src/lib/github.ts` の `releaseCreate`。macbuild から publish の module を import しない。`gh` の argv の意味だけ写す。

## 実装時の範囲

葉を 2 つ足す。版は実装するコミットで 0.7.0。

- `macbuild upload` … mac200 上で一時 HTTP の受け口を開き、zip を 1 回受ける。受信前に stderr に `macbuild: upload: <url>` と `macbuild: upload-key: <key>` を各 1 行出す。stdout は終了時の JSON 1 つだけ。
- `macbuild release` … キーからローカルの受信済み zip を確保する。または、呼ぶ側が元から持つ http/https の URL から zip を取る。中の code を署名し、host の `gh` で GitHub release の asset にする。

呼ぶ順は文書の「呼ぶ順」。superbash 本体はこの作業ディレクトリに無い。本体は触らない。発行は macbuild の葉が行う。

## やってはいけないこと

- 一時 URL が今無いことを理由に、発行を作らない。発行がこの話の肝。
- 短いキーを URL の token と兼用する、HTTP の認証に使う、任意の file path として扱う。
- キーから upload の URL を復元し、HTTP で取り直す。
- `macbuild sign` の「外側を 1 回 codesign」を `release` に流用する。中の Mach-O と bundle は未署名か別 identity のまま残り、`--verify --deep --strict` が通らない。
- `codesign --deep --sign` を使う。順が逆になり、一部の code を落とす。深い方から署名し、最後に外側の `.app`。
- 未署名の code に `--preserve-metadata` を付ける（codesign が失敗する）。その code だけ preserve を外す。flag は足さない。外側に渡した `entitlements` は外側だけ。
- 公証・staple・Gitea・署名済み zip の一時 HTTP 配布・notes 本文の文字列渡し・upload の寿命を release 成功に束縛すること。文書の「範囲外」にある。
- 決めの文書より先に実装する。範囲を広げる実装は、文書を直す前にしない。

## 署名

文書の「署名の範囲」が正。各 code の引数の種類は今の `sign` と同じ（`codesign.ts` の `PRESERVE`、identity のときだけ timestamp、ad-hoc は timestamp なし、hardened runtime は無条件に付けない）。

確かめは外側に `codesign --verify --strict --deep`。中の code が一つでも期待の種類（identity なら certificate、無ければ adhoc）でなければ失敗。Authority と TeamIdentifier は出力しない。

identity は host の設定から codesign に渡すだけ。引数、出力、URL、log に出さない。失敗 message は今の sign と同じく伏せる。upload の token も伏せる（`<upload-token>`）。入力の url を stderr にそのまま出さない。URL の案内の 1 行だけが例外。短いキーに URL の token を含めない。

## upload とキーの境界

- URL は実行時に scheme・host・port・token を繋ぐ。source に `http://` の直後が英数の定数を置かない（`tests/static.test.js` の既存の禁止。実装前にそのテストの文言を読む）。
- token は 32 byte の乱数の hex。query も fragment も付けない。
- 既定 listen は `127.0.0.1:0`。`0.0.0.0` と `::` は `--advertise` が無ければ終了 2。届く名前を推測しない。
- TLS はしない。firewall は変えない。
- 保存は `$TMPDIR`。TTL 既定 60 分。上限既定 4 GiB。設定 file に listen も URL も置かない。
- キーと保存物の対応情報は、同じ実行ユーザーの別プロセスが解決できる、所有者だけが読み書きできる一時領域に置く。host の設定 file には置かない。
- キーは受信前に発行する。受信・検査の完了前は利用不可。不明・未受信・期限切れのキーは `release` で終了 2。待たない。
- 終了時の JSON の `uploadUrl` は token を伏せる。キーは `uploadKey` として残してよい。
- TTL で受け口を閉じ、受信 zip とキーの対応情報を消す。release の成功では寿命を変えない。
- zip は `.app` が 1 つ。`..`、絶対 path、展開先の外へ出る symlink は終了 2。dmg 単体は受けない。
- `macbuild tauri` の lock は取らない。

## release の境界

- 必須 positional の `source` はキーまたは http/https の成果物 URL。キーならローカル参照。URL なら userinfo・query・fragment は不可。URL 検査の意味は `tools/publish/src/lib/common.ts` の `normalizeUrl` と同じ。code は写してよいが、publish を import しない。
- キーの場合は TTL 内に `release` 自身の作業領域へ保存物を確保する。その後の署名とリリースを upload の TTL による削除と競合させない。
- 必須のリリース引数は `repo` と `tag`。任意は `title`、`notesFile`、`target`、`draft`、`prerelease`。`assets` は渡させない。署名した zip をこの葉が 1 つ付ける。
- `github release create` の args key（`tools/publish/src/command/github/release/create.ts`）: `title`、`notesFile`、`target`、`draft`、`prerelease`、`assets`（string。`release` では出さない）、positional の `repo`、`tag`。flag の綴りは manifest。
- 出力の release URL は `gh` が返した物だけ。`https://github.com/...` を組み立てない。
- 署名の後に `gh` が失敗しても、署名済み zip の path は消さない。upload の TTL の削除対象にしない。既にある release への上書きはしない。
- 子 process は引数の配列。shell を通さない。子の環境は `scrubEnv`。

## 終了 code

文書どおり。upload は codesign も `gh` も要らない。release の 2 には不明・未受信・期限切れのキーを含む。release の 4 は darwin 以外、codesign が無い、`gh` が無い、host の設定の誤り。

## 実装時に合わせる固定

行番号や過去の検索結果は当てにせず、編集前に再検索すること。

- `.manifest/toolconfig.json` の葉、usage、exitCodes。`macbuild sign` の usage は `macbuild sign [--entitlements <plist>] [--no-timestamp] <path>`。
- `tests/spec.test.js` の葉の名前と version `0.7.0`。
- `tests/citty.test.js`。manifest の args と citty の定義を照合する。`--no-xxx` は boolean の xxx（default: true）。
- `tests/argv.test.js`。`macbuild sign` の argv 例がある。新しい葉の argv を足す。
- `tests/exitcodes.test.js`。`'macbuild sign': ['codesign']` がある。
- `tests/static.test.js` の `http://` 定数の禁止。ファイルを読んでから URL を組む。
- README の葉の表と、秘密を伏せる節。
- `package.json` の `0.7.0` と、各 command の version が `main` の `meta.version` と同じ、という citty の照合。

テストは偽の codesign と偽の `gh` で足す。実在の identity も実在の repo も要らない。既存の偽は `tests/helpers/env.js` の `FAKE`。

## 手順は文書に固定済み

`docs/macbuild-sign-release.md` の「実装前に固定した手順」が正。要約:

- キーは 16 byte の hex（32 文字）。token は 64 文字。衝突は 8 回まで掲き直し、だめなら終了 1。
- 保存は `$TMPDIR/superbash-bantou-upload/keys/<key>/`（`0700`、file は `0600`）。`meta.json` の `pending` → 検査後 `ready`。
- `release` は作業 dir へ copy してから署名する。コピー中に消えたら終了 2。署名済み zip は upload が消さない。
- zip は Node の zlib。`unzip` と `ditto` は使わない。
- Mach-O の magic と bundle 拡張子は文書の一覧だけ。未署名は `code object is not signed at all`。
- `gh` の argv は publish の `releaseCreate` と同じ意味。flag の綴りは manifest。リダイレクトは追わない。

## 検証

文書更新後は 2 文書と実装の整合、0.7.0 の版番号の一致を確認する。検証ログは静的検査の走査対象になるため、repo 内に生のテスト出力を書かない。出力はメモリで受け、表示時もローカル home path を伏せる。

実装時は `npm test` の前に `npm run build`（`scripts/build.mjs`。テストは `tools/macbuild/dist/cli.mjs` を起動する）。darwin 以外では upload も release も終了 4 で、受信サーバーは立てない。

## 再開時の進捗チェックポイント

この節は上の実装前の記述より新しい作業状況。実装完了・公開済みを意味しない。

- package と manifest は作業ツリーで 0.7.0。upload/release の葉と取得・zip・保存・内部署名の実装が追加されている。未コミットの既存変更を戻さない。
- publish の版固定テストを 0.7.0 に合わせ、argv の upload/release 往復ケースを追加した。
- `tests/helpers/app-release.js` と `tests/upload.test.js` を追加。直近の upload 単体実行は 8 件中 pass 7 / fail 0 / skip 1（darwin）。TTL 引数の二重指定はテスト側を修正済み。
- `tests/release.test.js` を追加済み。偽の codesign/gh、ローカル HTTP、ローカルキーによるテストを含め、直近の全テストは darwin 上で 112 件中 pass 111 / fail 0 / skip 1。直前に build も成功済み。skip は darwin 以外向けのケース。
- zip の切断・local header 不一致・central directory の位置・Unicode 正規化後の重複・dir の内容を拒否する境界テストを追加した。
- upload → POST → release の連携テストを追加。受信前のキーでは署名・公開せず、受信後は参照でき、TTL 後は upload の保存物だけ消えて署名済み asset が残ることを、偽の codesign/gh で確認した。
- release の失敗時 asset 保持、秘密の伏せ、内部署名の順序、キー状態、URL の redirect/サイズ制限をテストした。実在の署名や公開の成功を意味しない。
- 全テストで一度失敗した原因は、repo 内の検証ログに残ったローカル home path。既存ログの該当部分を伏せ、出力をメモリに受けて再実行し成功。静的検査は緩めていない。
- `git diff --check` は成功。ただし `git diff --stat` に未追跡の実装・テスト・docs は含まれないため、それだけで変更全体を確認済みとしない。
- 決め文書と handoff の版・検証件数を更新。zip・キー保存・内部署名の実装を読み、境界・連携テストを補って全テストを再実行した。README の command 表を分断していた空行も修正済み。
- package.json と package-lock.json の本体・root package の版はすべて 0.7.0 と確認済み。未追跡は 16 files で、既存の `.test-results.log` と `.upload-test-results.log` を含む。これらのログは今回の検証出力先には使っていない。
- 未追跡を含む変更ファイル一覧を確認し、`npm pack --dry-run --ignore-scripts --json` で配布対象を照合した。配布対象は 64 files。manifest と macbuild/publish の両 dist は欠落なし。upload/release の新規 source も含まれる。検証ログ・node_modules・.git の混入なし。package の files は `.manifest/` と `tools/` で、docs と tests は配布対象外。
- 配布確認後の `git diff --check` は成功。直近の build と全テストは成功（darwin: 112 件中 pass 111 / fail 0 / skip 1）。この追記後にも差分の空白検査を行う。
- ローカルの実装・自動テスト・配布対象の確認まで実施済み。実在の identity による署名、実際の GitHub release 作成、リモートからの転送は未検証。stage・commit・push・公開は行っていない。次に実環境検証へ進む場合は、対象と実行許可を確認してから行う。
- 実在の identity・repo は使わない。公開・push・release の実行は行っていない。
- 進捗の handoff 更新は依頼どおり 10 ターン時と 18 ターン時に行う。省略された履歴があり通算の正確な位置は不明なため、このチェックポイント以降の応答を起点に数え直し、10・18 ターンで更新する。

## 2026-12-23 追記: agent-hand/superbash#10（事前登録なし・Git なしの遠隔署名。MCP 制御＋HTTP 自動転送）— 未完了

この節は 2026-12-23 朝までの古い状態（実機の検証より前）。#10 の最新の状態は末尾の「2026-12-23 追記 2」の節。この節と上の節は記録としてそのまま残す。

- 対象: repo agent-hand/superbash-bantou、branch `r10-remote-signing`（作業元の worktree は superbash の `.scratch/r20/wt-r10`）。commit は `c7ffd20` → `93acfdd`（配置 script と手順）→ `3a378b8`（証明書を応答に載せる）で、push 済み。
- 実施内容:
  - service: 受け渡し口の TLS を service が終端する設定の時、prepare-upload・prepare-download の応答に `tls`（`cert_pem`・`cert_sha256`）を載せる（`service/src/core.ts`）。
  - 呼び出し元 `ops/r10/remote-sign.mjs`: 受け渡し先の host を MCP の接続先と同じ host に固定。応答の証明書 1 枚に固定して PUT/GET。取得は一時名へ書き、照合の後にだけ正の名前へ置く。同名の file があれば消さずに失敗で終える。
  - 配置 script `ops/r10/r10-lan.sh`・`ops/r10/r10-config.cjs`（apply・rollback・status、設定値の検査）。
  - 文書: `docs/release-service.md` 3.1・3.4、`docs/release-service-ops.md`。試験: `tests/release-daemon.test.js` に証明書の試験を追加。
- 検証の実施結果（すべて手元。署名の実行系は偽物で、実物の codesign の検証ではない）:
  - `npm test`（`3a378b8` の内容）: tests 177 / pass 176 / fail 0 / skipped 1。
  - MCP 経由の通し（superbash の `.scratch/r20/mcp-e2e.cjs`）: 合格。`--cacert` なしで 受付 → PUT → submit(verify) → status → prepare-download → GET → SHA-256 照合。同名 file の拒否も合格。
  - 証明書の固定の拒否系（`.scratch/r20` の pin-neg）: NG 0 件。独立試験（`.scratch/r20/indep-test/`）: 10 件 PASS。
- 未実施・未検証:
  - 署名用 Mac（mac200）への配置。`r10-lan.sh` は mac200 で一度も実行していない（apply・rollback の実動は未検証）。
  - 別端末（mini10）からの実接続、実物の identity での署名、`codesign` の検証。
  - mac200 の設定変更・OS 再起動・logout・本番環境の変更はしていない。
- 阻害要因: #10 に書いた疑問 Q1〜Q4 の回答が未着（Q1 証明書を応答に載せて固定する案の採否、Q2 どの既存 LAN 入口へ葉を足すか、Q3 認証なしの LAN の主体へ本物の identity を許すか、Q4 適用の許可と順序）。回答まで mac200 は変えない。
- 再開手順:
  1. agent-hand/superbash#10 のコメントと sam の返信で Q1〜Q4 の回答を読む。
  2. 回答に沿って `r10-lan.sh` の params を作る（`docs/release-service-ops.md` の該当節）。
  3. mac200 で未完了 job が無い事を確かめて `r10-lan.sh apply <tgz の sha256>`、`status` で確認。
  4. mini10 から既存の MCP URL だけで `remote-sign.mjs` を実行し、SHA-256 の一致・`codesign` の検証・拒否系（別主体・期限切れ・使用済み token）を確かめる。
  5. `r10-lan.sh rollback` の実動を 1 回確かめ、結果を #10 へ書く。

## 2026-12-23 追記 2: agent-hand/superbash#10 — 一時の並行環境で実機検証は成功。本番への配置は未実施

この節が #10 の最新の状態。

- 対象: repo agent-hand/superbash-bantou、branch `r10-remote-signing`（worktree は superbash の `.scratch/r20/wt-r10`）。
- 経緯: #10 の保留解除コメント 7967262112（既存の identity・署名方式を使い回す。新しい鍵の作成・既存鍵の変更・外部公開・資格情報の転送・OS 再起動・logout は禁止）に従い、本番の service・入口に触れない一時の並行環境で検証した。
- 実施内容:
  - 並行検証の script `ops/r10/r10-par.sh`（up・status・down）を追加。mac200 の上で、候補版を別 data dir `/var/db/superbash-release-r10par`・別 socket・受け渡し口 `192.168.1.200:8444`・MCP の入口 `192.168.1.200:17394`（superbash 0.4.2、`--allow-cmd release`）で一時起動する。launchd の job は plist を `/Library/LaunchDaemons` に置かない形で、再起動後は残らない。
  - 並行環境の設定: `projects` は 0 件。未登録製品の固定ポリシー `r10-lan` へ、本番の `bantou-desktop` の登録と同じ方式（self-signed・runtime）と同じ証明書の指紋を写した。`signing` と受け渡し口の TLS の設定は本番の値を参照した（同じ署名用 keychain・同じ受け渡し口の証明書。鍵・証明書は作っていない）。
  - `service/dist/release-service.mjs` を、検証に使った候補 tgz（sha256 `aa429751b0e88f4ab22f4db6eb99049f5197add10f34db935ebef4d7f1ef9d28`）の中身と同じ物（sha256 `94372542decee828f5c02f008ed2566fd467e8eafaa75d8a12232a712e7ae828`）へ更新した。それまでの commit の dist はこれと違っていた。
- 確認できた事実（実機。呼び出し元は mini10 = Linux x64・node v20、作業 dir は Git の repo ではない）:
  - `node remote-sign.mjs --mcp http://192.168.1.200:17394/mcp --project r10-hello --version 0.0.1 --kind cli-archive ...` が終了コード 0。prepare-upload → PUT http=201 → submit → status は state=succeeded・signing.method=self-signed・verified=true（job `job_08T71ZVCPR31`）→ GET http=200。
  - 入力は 1229 bytes・sha256 `a71bbc1d…8532`。取得物 `r10-hello-0.0.1-signed.zip` は 2784 bytes・sha256 `9bcb8a2e3c82f9f0a0ed1284a3b7c28fc4092362bc575d345a4abb9ddda2e692`（service の応答・mini10・arm64 の Mac へ写した物で一致）。
  - arm64 の Mac で `codesign --verify --strict` が終了コード 0。flags=0x10000(runtime)、Authority=bantou code signing。leaf 証明書の SHA-256 は `694940AF16579A477C3D96F3D3AC9CF91F32F085644D7735F2FF3D517D3B72FA`（既存登録の指紋と一致）。実行は終了コード 0。
  - 本番: service（127.0.0.1:8443）は検証の前後で同じ pid。入口 7391・17392・17393 は待ち受けたまま。本番の設定 file の更新時刻は変わらず、未完了 job は前後とも 0 件。
  - 片付け: `r10-par.sh down` が終了コード 0。mac200 の並行用 dir・job・8444/17394 の待ち受け・`~/r10-par-stage`、mini10 の `~/r10-par-client` が無い事を読み取りで確認した。
  - 1 回目の up は data dir を作っていなかったため service が EACCES で終了した。script に data dir の作成を足して 2 回目で起動した。
  - 結果は #10 のコメント issuecomment-7967868584 に書いた。
- 未実施・未検証（完了として扱わない）:
  - 本番への配置。候補版は本番の service・入口へ入れていない。既存の LAN の入口 17392・17393 は `--allow-cmd macbuild` だけで、`release` は呼べない。`r10-lan.sh` は mac200 で一度も実行していない（apply・rollback の実動は未検証）。
  - app-archive・dmg 出力・実製品（Bantou Desktop / JAI TUI）の入力での通し。実機で通したのは小さな CLI 1 件だけ。
  - 実機での否定系（証明書が違う受け渡し口、上限超過、期限切れ、使用済み token）。手元の試験（署名の実行系は偽物）では合格済み。
  - 再起動後の動作。OS 再起動・logout はしていない。
- 阻害要因: 本番への配置の形（#10 の Q1〜Q4）の回答が未着。17392 の入口は元の形で起動し直せない事を確認済み（試験起動が package.json を読めず失敗）なので、既存の入口を止める案は戻せなくなる恐れがある。別 port（17394/8444）を常設する案なら既存の経路に触れない。
- 再開手順:
  1. agent-hand/superbash#10 のコメントと sam の返信で、配置の形（既存の入口を起動し直すか、別 port を常設するか）と Q1〜Q4 の回答を読む。
  2. もう一度だけ実機で試すなら: 候補 tgz を mac200 の `~/r10-par-stage/` へ置いて展開し、`ops/r10/r10-par.sh` を同じ dir へ置いて `zsh r10-par.sh up` → mini10 から `remote-sign.mjs --mcp http://192.168.1.200:17394/mcp ...` → `zsh r10-par.sh down` → `rm -rf ~/r10-par-stage`。
  3. 残りの実機検証（app-archive・dmg・実製品の入力・否定系）を並行環境で通す。
  4. 回答が出たら本番へ配置し（`docs/release-service-ops.md` の該当節）、結果を #10 へ書く。

- 試験の補足（commit の前、手元。署名の実行系は手元の物で、mac200 の実機ではない）: `npm test` の 1 回目は tests 177 / pass 175 / fail 1 / skipped 1 だった（`tests/release-bundle.test.js:94` の dmg 梱包が dmg-verify の段で signature-mismatch）。同じ試験 file だけの再実行は 2 回とも 4 件 pass。その後の全体の再実行は tests 177 / pass 176 / fail 0 / skipped 1 で終了コード 0。1 回目の失敗の原因は未特定（再現していない）。失敗した job の dmg の mount が 1 つ残ったので手で外した。再 build した dist は検証に使った物と同じ（sha256 94372542…）。
