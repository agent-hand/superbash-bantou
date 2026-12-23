# SB-D 4.1: 合成 fixture・実測 verify・証跡整形（別 Mac 実測用）

別の通常リモート開発 Mac で、既存 LAN の Superbash MCP URL だけを使う。署名ホストへ ssh・scp・port 転送はしない。
(この file は `inventory.md` の担当と名前が重ならないよう `README-4.1.md`。)

| file | 役割 |
|---|---|
| `fixture/make-fixture.sh` | 未登録の合成 CLI `sbd-hello` の入力 zip を作る（未署名・Git 不要） |
| `../r10/remote-sign.mjs` | 既存の呼び出し CLI（受付→PUT→submit→status→GET→照合） |
| `verify-artifact.sh` | 取得物の実測（sha256・codesign・Authority・flags・leaf 証明書・arch・起動）を JSON 1 個で出す |
| `evidence.mjs` | 証跡の追記・整形（内部用／`--public`）・チェックリスト照合 |
| `checklist.md` / `checklist.json` | Issue #22 の終了条件 1〜4 の step。`build-checklist.mjs` から生成 |

以降、`$SB=ops/sb-d`、記録 file を `rec=./evidence/records.jsonl` とする。

## 1. 入力を作る
```sh
$SB/fixture/make-fixture.sh --version 0.1.0 --out ./fx             # 毎回違う sha256（nonce が時刻由来）
$SB/fixture/make-fixture.sh --version 0.1.0 --nonce n1 --out ./fx  # 同じ引数なら同じ中身（再現）
$SB/fixture/make-fixture.sh --version 0.1.0 --universal --out ./fx # arm64+x86_64
```
stdout は 1 行 JSON（`name,version,nonce,arch,bytes,sha256,zip,linker_adhoc`）。zip の頂は `sbd-hello-<版>/`（受付検査 layout=dir）。arm64 は linker の ad-hoc 署名が付いたまま（`linker_adhoc:true`）。

## 2. 署名→取得（既存 CLI）
```sh
node ops/r10/remote-sign.mjs --mcp <MCP の URL> --project <登録 id> --version 0.1.0 --kind cli-archive \
  --file ./fx/<zip> --out ./got [--cacert <pem>] | tee ./sign.log
```
- 引数は `--key value` の対だけ（真偽フラグは無い）。出力 URL は `<url>` に伏せられる。
- 終了コード 0 / 1 / 2（引数不正）。最後の行 `result=OK|FAILED`。
- job ID と成果物は `submit: job_id=…` の行と `summary: {…}`（`job_id`・`artifacts[].name/sha256/bytes/file`）から写す。
- `--out` に同名 file があると止まる（上書きしない）。毎回新しい dir を使う。

## 3. 実測
```sh
$SB/verify-artifact.sh ./got/<成果物> --expect-sha <status の sha256> \
  --expect-authority 'bantou code signing' --expect-runtime yes \
  --expect-leaf-sha256 694940AF16579A477C3D96F3D3AC9CF91F32F085644D7735F2FF3D517D3B72FA \
  --expect-archs x86_64,arm64 --run '--version'      # --run を付けた時だけ起動する
```
JSON の `checks` は項目ごとに `pass/fail/skip`（期待値を指定しない項目は skip）。fail があれば終了 1。zip・tar.gz・単体 Mach-O・`.app` を含む dir を受ける。keychain には触れず、署名もしない。

## 4. 証跡に残す
```sh
jq -n --argjson v "$(…verify の JSON…)" '{step:"4-cli-verify",host:"mac-b",startedAt:"…Z",endedAt:"…Z",exitCode:0,jobId:"…",product:"sbd-hello",version:"0.1.0",verify:$v}' \
  | node $SB/evidence.mjs append --file $rec
```
`append` は検査（壊れた入力は終了 2・追記なし）し、URL の query・token・header 値・環境変数の値・秘密 path を伏せて追記する。合格は書けない（`exitCode` 0 か verify の pass から導く）。`status` に書けるのは `fail` / `skip`。

## 5. 整形と照合
```sh
node $SB/evidence.mjs render --file $rec --out ./internal.md   # 内部用（全項目）
node $SB/evidence.mjs render --file $rec --public              # 公開 Issue 用
node $SB/evidence.mjs check  --file $rec                       # 必須 step の欠け・不合格・未実施を列挙。欠けがあれば終了 1
```
`--public` は、合成 fixture（製品名 `sbd-`・`r10-` 始まり）以外の行を「合格/不合格/未実施」と job ID だけにする。host・command・note も出さない。

## 試験
```sh
SBD_TMP=.scratch/sb-d/tmp node --test ops/sb-d/test/evidence.test.mjs
node ops/sb-d/build-checklist.mjs   # checklist を編集したら再生成
```
