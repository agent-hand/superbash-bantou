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

## 2026-12-23 追記 3: agent-hand/superbash#10 — 並行環境で app/dmg・実製品・拒否系は成功。現行入口 7391 への配置は未実施（判断待ち）

- branch: `r10-remote-signing`。この節が最新。追記 2 の「未実施」のうち app-archive・dmg・実製品・一部の否定系はこの節で実施済み。
- 実施内容:
  - `ops/r10/r10-par.sh` を組み直した: socket 2 本（主体 `r10-lan` は入口 17394、`r10-lan-dmg` は入口 17396）、policy は `r10-lan` が zip・50MB・arm64、`r10-lan-dmg` が app の dmg・100MB・arm64。`projects` は本番の `bantou-desktop`・`jai-tui` の登録の写しで、権限は `r10-lan` の upload・verify だけ（配布の設定は写さない）。
  - mini10 から `ops/r10/remote-sign.mjs --mcp` で通し 4 件・拒否系 4 件を実行し、成果物を手元の arm64 Mac で検証した。
- 確認できた事実:
  - 通し 4 件は終了コード 0、job は succeeded・verified=true: 未登録 app → zip（`job_T6CGD8RA620H`）、未登録 app → dmg（`job_BJQPRGH5V1X8`）、`jai-tui` 0.5.2 → tar.gz（`job_RY1MZ1PAB0Z1`）、`bantou-desktop` 0.1.124 → dmg・`bantou.app.tar.gz`・`.sig`・`latest.json`（`job_J5R0DJP931VT`）。取得した 7 file は応答・mini10・手元で sha256 が一致。
  - 手元の検証: 署名された物は全て `codesign --verify --strict --deep` 終了コード 0、flags=runtime、Authority=bantou code signing、leaf の SHA-256 は `694940AF…72FA`（既存登録の指紋と一致）。dmg 2 個は `hdiutil verify` 終了コード 0。`jai-tui` は x86_64+arm64 で `--version` が `jai-tui 0.5.2 (de1aa975)`、Bantou の 2 app の Mach-O は全て arm64。`latest.json` の signature は `.sig` と一致。
  - 拒否系 4 件は終了コード 1: arch 違い=`arch-mismatch`、Mach-O 無し=`archive-invalid`、上限超え=`upload-too-large`、許可外の種類=`kind-not-allowed`。
  - 現行利用入口は mac200 の `127.0.0.1:7391`（LaunchDaemon `io.agent-hand.superbash-release`、user `test`、socket `remote.sock`・主体 `r4-remote`）。本番の config に `policies` は無い。`remote.sock` へ接続できるのは `test` と `_sbrelease` だけ。未完了 job 0 件、7391・8443 の確立済み接続 0 件（読み取りの時点）。`claude` 2.1.353 は入口の起動し直しの後も同じ session で呼出しが通った（一時入口での実測）。
- 変更ファイル: `ops/r10/r10-par.sh`、この文書。
- 未実施・未検証:
  - 本番への配置（同じ MCP URL 7391 で release の未登録製品を受ける事）。本番の service・入口・設定・鍵・証明書は変えていない。入れ替えと rollback の script は未作成。
  - Bantou の app の起動、dmg からの install、updater での更新の実動。実製品の配布。
  - 実機の否定系の残り（証明書が違う受け渡し口、期限切れ、使用済み token）。
  - 再起動後の動作（OS 再起動・logout はしていない）。
- 阻害要因: `policies` を足す先の判断が未着（sam へ送信済み、#10 のコメントにも記載）。(a) `r4-remote` へ足す案は `docs/release-service-ops.md` 7 節と `ops/r10/r10-config.cjs` の拒否から外れる。(b) 入口 7391 の socket を別 socket へ替える案は plist の変更が要り、user `test` が mode 600 の socket へ届くかは未確認。`ops/r10/r10-lan.sh` は別 socket の追加が前提で、入口の plist を触らないので、どちらの案にもそのままでは使えない。
- 再開手順:
  1. sam の返信と #10 のコメントで (a)(b) の判断を読む。
  2. 判断に沿って、本番の入れ替えと rollback の script を作る（控える物: 本番の package・入口の tgz・`etc/config.json`・plist。入れ替えの前に未完了 job 0 件と確立済み接続 0 件を確かめる）。
  3. 入れ替え → 7391 から未登録製品の通し 1 件と登録済み製品の verify 1 件 → 失敗したら rollback。結果を #10 へ書く。
  4. 並行環境をもう一度使うなら: 候補 tgz を mac200 の `~/r10-par-stage/` へ置いて展開し、`zsh r10-par.sh up` → 試験 → `zsh r10-par.sh down`。

## 追記（2026-12-23 07:08）: 現行入口 7391 を同じ MCP URL で release 対応にする準備（未適用・sam の判断待ち）

最新の状態。これより前の節は当時の記録。

### 実施内容と確認できた事実
- 現行利用入口は mac200 の `http://127.0.0.1:7391/mcp`（LaunchDaemon `io.agent-hand.superbash-release`、user `test`、socket は `run/remote.sock`・主体 `r4-remote`）。この URL を引数に持つ `claude` 2.1.353 が mac200 に 9 本あった。
- 本番 config に `policies` は無い（keys は dataDir・sockets・upload・projects・signing、projects 12）。入口は起動時に command の一覧を固定する（一時入口で実測）ので、同じ URL で使うには package の入れ替えと入口の起動し直しが要る。
- `remote.sock` へ接続できたのは `test` と `_sbrelease` だけ（koube・claude-cli・nobody は EACCES）。
- 配置の時点の `status`: 未完了 job 0、7391・8443 の確立済み接続 0、入口の一覧に `prepare-download` は 0。
- 案 (a) 用の script を追加: `ops/r10/r10-entry.sh`（apply・rollback・status）と `ops/r10/r10-entry-config.cjs`（`policies.r4-remote` だけを足す）。mac200 の `~/r10-entry-stage` へ候補 tgz（sha256 aa429751…9d28）と一緒に配置済み。

### 検証
- 実施: `zsh -n`・`node --check` rc=0。偽の config で `r10-entry-config.cjs` の正常 1 件（policies 以外は不変）・拒否 3 件（file 不変）。mac200 で `r10-entry.sh status`（読み取り）。
- 未実施: `r10-entry.sh apply` と `rollback` の実行。7391 経由の実署名。

### 残作業・阻害要因
- 阻害: `policies.r4-remote` の追加は ops 文書 7 節（認証の無い入口へ署名の機能を開けない・policies は別 socket mode 600）と `r10-config.cjs` の拒否から外れる。sam へ疑義を送信し、#10 へもコメントした（issuecomment-7969409173）。返信は未着。本番は変えていない。

### 再開の手順
1. sam（または #10）の回答を確かめる。
2. 可なら mac200 で `zsh ~/r10-entry-stage/r10-entry.sh status` → `zsh ~/r10-entry-stage/r10-entry.sh apply aa429751b0e88f4ab22f4db6eb99049f5197add10f34db935ebef4d7f1ef9d28`。`apply_exit=0` と `mark_in_list` が 1 以上である事を見る。
3. mac200 の中から `remote-sign.mjs --mcp http://127.0.0.1:7391/mcp` で未登録製品を署名し、既存の `claude` の session から呼出しが通る事を確かめ、結果を #10 へ書く。
4. 戻す時は `zsh ~/r10-entry-stage/r10-entry.sh rollback`。不可の回答なら `rm -rf ~/r10-entry-stage` で片付け、別 socket の案を作る。
- branch: `r10-remote-signing`、worktree: `.scratch/r20/wt-r10`。

## 追記（2026-12-23 07:26）: 入口の入れ替え script を写しで検証（本番は未適用・sam の判断待ち）

最新の状態。これより前の節は当時の記録。

### 実施内容と確認できた事実
- `ops/r10/r10-entry.sh` の対象を環境変数（`R10E_ROOT`・`R10E_STAGE`・`R10E_SVC`・`R10E_ENT`・`R10E_EPORT`・`R10E_UPORT`）で差し替えられるようにした（指定が無ければ本番の値）。`ops/r10/r10-etest.sh`（写しの up・down・status）を追加。commit 867f73b。
- 写し: mac200 の `/var/db/superbash-release-r10et`、job `io.agent-hand.release-service-r10et`・`io.agent-hand.superbash-release-r10et`、入口 127.0.0.1:17397、受け渡し口 127.0.0.1:8445。
- 写しで apply（`apply_exit=0`、一覧に `prepare-download` 3 件、`policies.r4-remote` 追加）→ 17397 経由で未登録製品 `r10-hello-et` を署名（`sign_rc=0`、`Authority=bantou code signing`、`codesign --verify --strict` rc=0）→ rollback（`rollback_exit=0`、一覧 0 件、config の sha256 は適用前と一致、その後の呼出しは `project-unknown`）。
- 本番は不変（pid 99863・56321、tgz 324a8e59…、config 6566809e…、控え `pre-r10e` 0 件）。

### 検証
- 実施: 上記（log は `.scratch/r20/mac200-etest2.log`〜`mac200-etest4.log`）。
- 未実施: 本番の入口 7391 での apply・rollback と実署名。自動で戻す経路。入口の起動し直しの後の既存 `claude` session の継続（写しでは未確認）。

### 残作業・阻害要因
- 阻害: `policies.r4-remote` を無認証の入口 7391 の socket へ足してよいか、sam の回答が未着（#10 の issuecomment-7969409173、agent-messenger で 2 回送信）。本番は変えていない。
- mac200 に残っている物: `~/r10-entry-stage`（script は環境変数対応の前の版）、`~/r10-etest-stage`、写し（rollback 後の状態で稼働中）、`~/r10-par-stage`。

### 再開の手順
1. sam（または #10）の回答を確かめる。
2. 可なら `~/r10-entry-stage` の `r10-entry.sh` を 867f73b の版へ置き換え、`R10E_*` を設定せずに `status` → `apply aa429751b0e88f4ab22f4db6eb99049f5197add10f34db935ebef4d7f1ef9d28`。
3. 7391 経由で未登録製品を署名し、結果を #10 へ書く。戻す時は `rollback`。
4. 写しの片付けは mac200 で `zsh ~/r10-etest-stage/r10-etest.sh down`、その後 `rm -rf ~/r10-etest-stage`。
- branch: `r10-remote-signing`、worktree: `.scratch/r20/wt-r10`。

## 2026-12-23 07:49 追記: 署名専用 socket の案（最新。上の r10-entry.sh の再開手順より優先）

### 実施内容
- 入口 7391 を同じ MCP URL のまま release 対応にする script を追加: `ops/r10/r10-sock.sh`・`r10-sock-config.cjs`・`r10-sock-config-test.cjs`・`r10-sock-sign.sh`・`r10-sock-rb.sh`（commit 7ddce32）。
- 方式: service に `sign.sock`（主体 `r10-sign`、mode 600、`run/` に user test の継承 ACL）を足し、入口の socket を差し替える。`policies` は `r10-sign` だけ。既存 12 製品の `grants.r4-remote` を `grants.r10-sign` へ写す。

### 確認できた事実（写し r10et、入口 17397）
- apply_exit=0、入口経由で未登録製品 r10-hello-sk 0.0.1 を署名（sign_rc=0、Authority=bantou code signing、verify_rc=0、台帳の主体 r10-sign）。
- `remote.sock` へ直接は project-unknown。rollback_exit=0、rollback 後の入口経由も project-unknown。
- 本番は前後で不変（service pid 99863、入口 pid 56321）。本番の読み取り: 未完了 job 0、確立済み接続 0、7391 を引数に持つ claude 9 process（koube）、台帳 r4-remote の succeeded 39・failed 18。
- 手元の log: `.scratch/r20/mac200-sock-apply1.log`・`mac200-sock-sign2.log`・`mac200-sock-rb1.log`・`mac200-prod-read1.log`。

### 未実施・未検証
- 本番 7391 での apply・rollback・実署名（稼働影響があるため止めている）。
- 入口の登録し直しの後の既存 claude session の継続。
- 過去の job（主体 r4-remote）が切り替え後の入口から参照できなくなる点は設計上の想定で、未実測。

### 阻害要因
- 本番適用の許可待ち（#10 のコメント、本文の控えは `.scratch/r20/issue10-comment-sock.md`）。

### 再開の手順
1. #10 と sam の回答を確かめる。
2. 可なら mac200 で `zsh ~/r10-sock-stage/r10-sock.sh status` → `apply aa429751b0e88f4ab22f4db6eb99049f5197add10f34db935ebef4d7f1ef9d28`（R10S_* は設定しない）。
3. 7391 経由で未登録製品を署名し、結果を #10 へ書く。戻す時は `rollback`。
4. mac200 に残っている物: `~/r10-sock-stage`、`~/r10-entry-stage`、`~/r10-etest-stage`、写し（案の適用前の状態で稼働中。片付けは `zsh ~/r10-etest-stage/r10-etest.sh down`）、`/tmp/r10sk`。
- branch: `r10-remote-signing`、worktree: `.scratch/r20/wt-r10`。

## 2026-12-23 08:13 追記: 署名専用 socket 方式の完成と実測（最新。上の 07:49 の再開手順より優先）

### 実施内容
- service に `readAs` を追加（commit e49c847）。主体 `r10-sign` から `r4-remote` の過去 job の status・download を読める。
- `ops/r10/r10-sock.sh` の apply に `R10S_ALLOW_EST=1` を追加（commit 41ae3e7）。既定は確立済みの接続があると止まる。
- 候補: commit 41ae3e72cc9fb08ef1d9142a8b8c25a43c5333d9、tgz sha256 f1179777834a55abe5cb91e4aa7184853d3fe1d3230cbbf4a691afbac9f1464b（mac200 の `~/r10-sock-stage` に配置済み）。
- #10 へ報告: https://github.com/agent-hand/superbash/issues/10#issuecomment-7971381636（本文の控えは `.scratch/r20/issue10-comment-sock2.md`）。

### 確認できた事実（写し r10et、入口 17397）
- apply 11〜12 秒、手動 rollback 10〜11 秒、自動 rollback は注入 A（起動時 throw）52 秒・注入 B（設定の書き換え失敗）12 秒で適用前へ戻った。
- claude 2.1.353 の同じ session が rollback・apply（R10S_ALLOW_EST=1）をまたいで次の呼び出しで張り直した。クライアントの設定変更なし。
- apply 後に入口経由で主体 r4-remote の job_HPR62FBS0DEA を読めた。
- 新候補で未登録製品 r10-hello-sk 0.0.5 を入口経由で署名（succeeded、Authority=bantou code signing）。remote.sock へ直接の 0.0.6 は project-unknown。
- npm test: tests 179・pass 178・fail 0・skipped 1。
- 本番は不変（service pid 99863、入口 pid 56321、config sha 先頭 6566809e6dc46d23）。2026-12-23 08:13 の読み取り: 7391 の確立済み接続 0、7391 を引数に持つ claude 9 process、台帳 r4-remote|failed|18 r4-remote|succeeded|39。
- 手元の log: `.scratch/r20/mac200-sock-inj1.log`・`mac200-sock-readas1.log`・`mac200-sock-sign5.log`・`claude-sock.log`・`claude-sock2.log`・`npm-test4.log`。

### 未実施・未検証
- 本番 7391 での apply・rollback・実署名（sam の指示待ち）。
- claude 2.1.353 以外の版の session の再接続、呼び出しの実行中に切替が重なった場合。
- 写しの再接続は ssh の転送越しで、本番の経路そのものではない。
- rollback が残す `pkg/package.pre-r10s.restored-*` の片付けは未実装。

### 阻害要因
- 本番適用は sam の指示待ち。

### 再開の手順
1. #10 と sam の回答を確かめる。
2. 可なら mac200 で `zsh ~/r10-sock-stage/r10-sock.sh status` → `apply f1179777834a55abe5cb91e4aa7184853d3fe1d3230cbbf4a691afbac9f1464b`。確立済みの接続で止まり、切ってよいと指示がある時だけ `R10S_ALLOW_EST=1` を付ける。
3. 7391 経由で未登録製品を署名し、過去 job の status を読み、結果を #10 へ書く。戻す時は `rollback`。
4. mac200 に残っている物: `~/r10-sock-stage`、`~/r10-entry-stage`、`~/r10-etest-stage`、写し（今は案の適用済みの状態で稼働中。片付けは `zsh ~/r10-etest-stage/r10-etest.sh down`）、`/tmp/r10sk`。
- branch: `r10-remote-signing`、worktree: `.scratch/r20/wt-r10`。

## 2026-12-23 08:29 追記: 本番 7391 を署名専用 socket 方式へ切替済み（最新。上の「本番適用は sam の指示待ち」は古い状態）

### 実施内容
- 利用者の指示で、候補 41ae3e7（tgz sha256 f1179777834a55abe5cb91e4aa7184853d3fe1d3230cbbf4a691afbac9f1464b）を本番へ適用した。2026-12-23 08:28:01〜08:28:25 JST、`r10-sock.sh apply`、`R10S_*` なし、直前は未完了 job 0・確立済み接続 0。
- 使った script: `ops/r10/r10-prod-switch.sh`（切替と確認、失敗時は rollback）、`ops/r10/mcp-probe.mjs`（MCP session の使い直しと張り直し）。
- #10 へ報告: https://github.com/agent-hand/superbash/issues/10#issuecomment-7971825433（本文の控えは `.scratch/r20/issue10-comment-prod1.md`）。

### 確認できた事実（本番、log は `.scratch/r20/mac200-prod-switch1.log`）
- apply_exit=0・13 秒。service pid 99863→84457、入口 pid 56321→84518（待ち受け 84535）、入口の socket は remote.sock→sign.sock、config sha 先頭 6566809e6dc46d23→88fe6c2007577882、tgz 324a8e5982bdf770→f1179777834a55ab、plist 0f4d82c90ce884e8→d0620a5ef03e0630。
- 同じ URL http://127.0.0.1:7391/mcp で、未登録製品 r10-hello-sk 0.1.0 が succeeded（job_B5PSWMQVJDAB、主体 r10-sign）、GET 200・照合一致、codesign verify rc=0、Authority=bantou code signing。
- 切替前の job_Z62PDJGNE8SZ を切替後に読めた。台帳は r4-remote failed 18・succeeded 39 に r10-sign succeeded 1 が増えただけ。
- 切替前の MCP session id は 404 Session not found、initialize し直すと通った（試験用 client）。
- 2026-12-23 08:29 の読み取り: unfinished_jobs=0 established=0、7391 を引数に持つ claude 9 process。

### 未実施・未検証
- 本番で動いている実際の Claude session の張り直し。
- Bantou Desktop・JAI TUI の製品そのものを本番 7391 経由で署名すること。
- 本番での rollback（未実行）。
- 写し（r10et、入口 17397）の片付け、rollback が残す `pkg/package.pre-r10s.restored-*` の片付けの実装。

### 再開の手順
1. #10 と sam の回答を確かめる。
2. 状態は mac200 で `zsh ~/r10-sock-stage/r10-sock.sh status`（入口の socket が sign.sock なら適用済み）。
3. 戻す時は `zsh ~/r10-sock-stage/r10-sock.sh rollback`（控え pre-r10s は本番に残してある）。
4. 次は実際の Claude session から release を 1 回呼んで張り直しを確かめ、製品（Bantou Desktop・JAI TUI）の署名を 7391 経由で行う。
- branch: `r10-remote-signing`、worktree: `.scratch/r20/wt-r10`。

## 2026-12-23 08:59 追記: 写し（r10et、入口 17397）を片付けた（最新。上の「写しの片付け」は実施済み）

### 実施内容
- 利用者の指示で、mac200 で `zsh ~/r10-etest-stage/r10-etest.sh down` を実行し、`/tmp/r10sk` を消した。本番 7391・8443 には触れていない。

### 確認できた事実（log は `.scratch/r20/mac200-etest-down1.log`）
- down_exit=0・3 秒。17397 の待ち受け 0、`/var/db/superbash-release-r10et` 無し、launchd の r10et の job 0。
- 本番は前後で同じ: service pid 84457、入口 pid 84518、config sha 先頭 88fe6c2007577882、tgz f1179777834a55ab、plist d0620a5ef03e0630、入口の socket は sign.sock、未完了 job 0・確立済み接続 0。控え pre-r10s は残っている。
- 手元（開発機）に 17397 の待ち受け・ssh の転送 socket・試験用 claude の process は残っていない。

### 残っている物（消していない）
- mac200 の `~/r10-sock-stage`（rollback に必要）、`~/r10-etest-stage`・`~/r10-entry-stage`・`~/r10-par-stage`（試験の資材）。
- 本番の台帳の試験 job job_B5PSWMQVJDAB（r10-hello-sk 0.1.0）。

### 未実施・未検証（変わらず）
- 本番で動いている実際の Claude session の張り直し、Bantou Desktop・JAI TUI の製品そのものの 7391 経由の署名、本番での rollback、`pkg/package.pre-r10s.restored-*` の片付けの実装。

### 再開の手順
- 写しが要る時は `zsh ~/r10-etest-stage/r10-etest.sh up` で作り直す。他は 1 つ上の追記の「再開の手順」と同じ。
- branch: `r10-remote-signing`、worktree: `.scratch/r20/wt-r10`。

## 2026-12-23 21:30 追記: 必要時起動の署名（#21、SB-A）の契約固定と基点の整備（最新。作業は継続中）

対象: agent-hand/superbash#21（親 #10）。worktree `.scratch/r21/wt-a`、branch `feat/sb-a-contract`、統合先 `feat/r10-on-demand`（SB-A だけが操作）。基点 `b5704cb0`。

### 実施内容

- 基点から `feat/r10-on-demand`・`feat/sb-a-contract` を作成（remote に新規追加）。
- 共通契約 `docs/on-demand-signing.md` を固定（`96117c2`、entry 名の訂正 `edce6fb`）。#22・#23・#24 に通知。
- `tools/*/dist` 6 file を作り直し（`4d69b2e`）。
- 基点・配備の差分の記録 `docs/on-demand-inventory.md` を追加（1.1 は Sonnet の棚卸しを SB-A が主要値を確かめ直して反映。棚卸しの原文は `.scratch/r21/inventory-1.1.md`）。
- #21 で Sam へ、正規の配布経路とプレリリース作成の承認を確認依頼。

### 確認できた事実

- main の中身は基点に全部入っている。版は main・基点・r20 とも 0.9.0。
- npm に `superbash-bantou` は無く（E404）、tag・release は 0 件。`github:…#<commit>` の pack は fresh cache 2 回で同じ物になった。
- 基点の CI は dist の差分（コメントの path）で失敗していた。`4d69b2e` の手元の結果は、作り直しの差分なし、tests 179・pass 178・fail 0・skipped 1。

### 未実施・未検証

- `4d69b2e` 以降の CI の合否（追記の時点で queued）。
- タスク 3（B/C/D の PR のレビュー・統合・fresh pack/install）: PR 待ちで未着手。
- タスク 4（版上げ・プレリリース・D への固定 ref と integrity の受け渡し）: Sam の回答待ちで未着手。tag・release・publish は作っていない。
- mac200 の実機は見ていない（記録だけ）。

### 再開の手順

1. #21 の Sam の回答、#22〜#24 のコメントと `feat/r10-on-demand` 宛ての PR を確認する。
2. `gh run list -R agent-hand/superbash-bantou --branch feat/r10-on-demand` で CI の合否を確認する。
3. PR ごとに独立してレビューし、`.scratch/r21/wt-a` で `npm ci` → `npm run build` → `git diff --exit-code` → `node --test` を通してから統合する。dist と版は SB-A が作り直す。
4. 承認の後に版を上げ、tag・prerelease を作り、commit の完全な ID・sha256・sha512 を #22 へ渡す。

## 2026-12-23 21:55 追記: 配布経路の確定、SB-D の先行レビュー、不安定な test の証拠（#21、SB-A。最新。作業は継続中）

上の 21:30 の節より後の状態。worktree `.scratch/r21/wt-a`、branch `feat/sb-a-contract`、統合先 `feat/r10-on-demand`（どちらも `55d9b58` にこの追記を足した所）。

### 実施内容

- Sam の回答（#21、12:34Z）を契約 `docs/on-demand-signing.md` 6 章へ反映（`55d9b58`）。
- SB-D の `feat/sb-d-deploy` を検証用の detached worktree `.scratch/r21/review-d` で先行レビュー（`a85c1ff` → `bdb78b8` → `a6c4ae5` → `6897fe6`）。結果は #22 に記載。SB-D の branch へは書き込んでいない。
- 不安定な test の証拠を #23 へ渡した（SB-C の担当の file なので SB-A は直していない）。

### 確認できた事実

- 配布経路: tag `v0.10.0-rc.1` と GitHub Release に、commit の完全な ID の固定取得を組み合わせる。npm への publish はしない。プレリリースの作成は、全 test・独立レビュー・秘密や非公開成果物の混入なしを確かめた後に可（Sam、#21）。
- tag・release は 0 件のまま（作っていない）。
- `a6c4ae5`: `npm ci` → build → dist の差分なし、tests 196・pass 195・fail 0・skipped 1、`ops/sb-d` の外の変更 0、pack に `ops/` は入らない。`6897fe6` はそこから `ops/sb-d/HANDOFF.md` だけの変更。
- `tests/release-daemon.test.js:536` の `download-served` の確認が、CPU 負荷つきの繰り返しで 26 回中 3 回・45 回中 1 回失敗する。失敗した回は `serveDownload` の `pipeline` が `ERR_STREAM_PREMATURE_CLOSE` で落ち、監査が `download-aborted` になる。`receiver.ts` とこの test は基点と同じ中身。CI の linux は `55d9b58` で 1 回これで失敗した。

### 未実施・未検証

- 上の不安定な test の修正（SB-C へ依頼中。原因の見立ては未検証）。
- SB-B・SB-C の PR は未着（remote に branch も無い。手元の worktree `.scratch/sb-b/wt`・`.scratch/sb-c/wt` で作業中）。レビュー・統合・fresh pack/install は未着手。
- 版上げ・tag・Release・#22 への固定 ref と integrity の受け渡しは未着手。
- CI の macos は queued のままで、合否を一度も見ていない。
- SB-D の Q1（LAN の旧入口）は Sam が確認中。mac200 の切替・隔離 worker の試験は未実施（SB-D）。

### 再開の手順

1. #21〜#24 の新しいコメント、`git ls-remote --heads origin`、`gh pr list -R agent-hand/superbash-bantou` を確認する。
2. SB-B・SB-C の PR ごとに、`.scratch/r21` の下へ detached worktree を作り、担当の範囲の外の変更・dist と版の変更が無い事、`npm ci` → `npm run build` → `git diff --exit-code` → `node --test`、秘密の検索を確かめる。`tests/release-daemon.test.js` は CPU 負荷 4 本つきで 40 回以上繰り返す。
3. `feat/r10-on-demand` へ統合し、SB-A が dist を作り直す。その後に SB-D の PR を受け取る。
4. `package.json` と `.manifest/toolconfig.json` の版を `0.10.0-rc.1` にし、fresh cache で 2 回 pack して同じ物になる事を確かめてから、tag `v0.10.0-rc.1` と prerelease を作る。commit の完全な ID・sha256・sha512 を #22 へ書く。

## SB-A 引継ぎ（2026-12-23 23:20 JST 時点、agent-hand/superbash#21）

この節が最新。これより前の節は当時の状態。

### 実施した事

- 統合 branch `feat/r10-on-demand`（基点 `b5704cb`）に PR #28（SB-D）・#29（SB-B）・#30 を merge 済み。版は `0.10.0-rc.1`（`a673a71`）。
- `8cf8074`: `ops/sb-d/inventory.md` を統合 branch の先端から削除。#22 のコメント 7992945053 で「サムの回答までは統合しない」と書いた file が PR #28 の合流で入っていた（SB-A の見落とし）。#21 に報告済み。
- `9a6a8f9`: 待ち時間の設定（`RELEASE_SERVICE_WAIT_MS`）の範囲外と受け渡し口の二重 close の回帰 test を追加し、無通信 120 秒の切断と `RELEASE_SERVICE_WAIT_MS` を `docs/on-demand-signing.md` に追記。
- SB-B の引継ぎ追記 `7e0d001`（`service/activation/HANDOFF.md` だけ）を merge。

### 確認できた事（SB-A の実行、macOS）

- `9a6a8f9` で `node --test`: tests 243・pass 242・fail 0・skipped 1。
- `9a6a8f9` の `git archive` から `npm pack` を 2 回: 2 回とも同じ byte 列（86 file）。`ops/`・`inventory`・`.scratch` は package に入っていない。秘密の pattern（private key、GitHub・npm の token など）と LAN address・home の path の一致は 0 件。
- `npm ci` と `npm run build` の後、dist の 7 file は追跡中の物と一致。
- linux の CI は `a673a71`・`8cf8074`・`9a6a8f9` で success。

### 未検証・未実施

- macOS の CI は queued のままで、結果を確認していない。
- tag `v0.10.0-rc.1`・GitHub Release・固定 ref・ハッシュは未確定。pack のハッシュは commit ごとの候補値で、#21 のコメントに記録する。
- SB-D の実機受入（mac200）は未実施。正式配備に SB-A は触れていない。
- `ops/sb-d/HANDOFF.md` と `ops/sb-d/evidence/` に LAN の address・home の path に当たる行がある（SB-A が数えた範囲で 1 行と 3 行）。行ごとの確認はしていない。

### 阻害要因

- `ops/sb-d/inventory.md` は `aaa47a7`（`feat/sb-d-deploy`）以降の公開の履歴と統合 branch の履歴に在る。履歴から消すには force push が要る。消すかそのままにするかはサムの判断待ち（#21）。判断が出るまで tag と Release は作らない。

### 再開の手順

1. #21・#22 でサムの回答を確認する。
2. 「そのまま」の時: 統合 branch の先端で `node --test` と pack 2 回の一致を取り直し、tag `v0.10.0-rc.1` を打ち、Release に tgz を置き、固定 ref（commit SHA）・sha256・sha512 を `docs/on-demand-signing.md` と #21 に書く。その後 #22 で SB-D に実機受入を依頼する。
3. 「履歴から消す」の時: 書き換えの範囲と手順を #21 で確認してから行う。他担当の branch は SB-A からは操作しない。
4. macOS の CI が queued のままなら、runner の状態を #21 でサムに確認する。

### 追記（2026-12-23 23:25 JST、SB-A）: `ops/sb-d/` の address の行の確認

上の「未検証・未実施」の 4 項目めを、`11dc4d3` で行ごとに確かめた結果で置き換える。pattern は `192.168.x.x`・`10.x.x.x`・`/Users/<name>`。

- `ops/sb-d/HANDOFF.md`: 1 行（219 行目、`192.168.1.200`）。同じ address は基点 `b5704cb` に 4 か所ある。
- `ops/sb-d/test/evidence.test.mjs`: 2 行（`192.168.1.5`、`10.0.0.2`）。基点には無い address で、test の入力文字列の中にある。
- `ops/sb-d/evidence/`: 一致なし。以前に書いた「evidence に 3 行」はこの pattern では再現しなかった。
- home の path: 一致なし。
- この pattern 以外（host 名など）は確認していない。

`11dc4d3` での確認: `node --test` は tests 243・pass 242・fail 0・skipped 1。pack 2 回は一致し、sha256 は `9a6a8f9` の時と同じ `8b530fe4…`。候補値は #21 のコメント 7995933221 に記録した。tag と Release は未作成。
