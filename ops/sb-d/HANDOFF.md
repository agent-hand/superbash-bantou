# SB-D 引継ぎ（agent-hand/superbash#22、branch `feat/sb-d-deploy`）

契約 7 章で SB-D が書いてよい所は `ops/` なので、引継ぎはこの file に置く（`docs/` は SB-A の持ち物。`docs/handoff-macbuild-sign-release.md` へは書いていない）。

## 2026-12-23 22:06 JST: SB-A（#21）へ移管して SB-D は終了（最新）

#22 冒頭の「12/23 22:03 担当移管」に従う。以降の統合・隔離受入・実機配備・別 Mac の実署名・後始末は SB-A が担当する。SB-D は再開・待機しない。

- PR: https://github.com/agent-hand/superbash-bantou/pull/28（`feat/sb-d-deploy` → `feat/r10-on-demand`。マージは SB-A）。差分は `ops/sb-d/` 配下だけ。
- 移管時点の確認: 未 commit・未追跡・stash は 0 件、統合 branch（`a5895ad`）に対して behind 0。tag 0、Release 0、SB-B/C の branch なし。
- 非公開の原本: 生 log 15 件は repo の外、SB-D の作業ディレクトリの `.scratch/sb-d/evidence/` に残してある（削除・移動・公開をしていない）。移管時に `evidence/RAW-MANIFEST.tsv` の sha256 と全件一致を再確認した。絶対 path と host は公開の場に書いていない。所在のメモを repo の外（SB-D の作業ディレクトリの `.scratch/sb-d/PRIVATE-HANDOFF-SB-A.md`）に置き、22:06 に agent-messenger でサムへ所在を送って SB-A への中継を頼んだ（送信は成功。サムの既読と SB-A への到達は未確認。届いていなければ SB-A はサムに確認する）。
- 本番（mac200）: SB-D は読み取りだけを行った。launchd・process・設定・npx cache・鍵・台帳・待受範囲・既存クライアントは変更していない。

### 再開手順（SB-A 向け）

1. #22 で Q1（LAN 入口）と、toolset の新しい指定記法・`.superbash.json` の仕様の確定を確認する。確定前に本番を変更しない。
2. 正式候補（tag・commit 完全 ID・sha256・sha512）が出たら `isolate-fetch.sh` で fresh cache の取得・照合・隔離起動を行う。これまでの実測は tag でない commit（`a00aead`・`55d9b58`）なので、配備対象の取得としては数えない。
3. サムの承認後に mac200 で `snapshot.sh take`、続けて `isolate-worker.sh` の `up`〜`down`（worker の起動・idle 終了・旧 job 保持）。
4. 切替と rollback の script は未作成。`inventory.md` の rollback 資材の節と `snapshot.sh` を基に作る。
5. 別 Mac の実測は `README.md` の流れ（`fixture/make-fixture.sh` → `ops/r10/remote-sign.mjs` → `verify-artifact.sh` → `evidence.mjs append / check`）。合否は `checklist.json` の 37 step。

### 未検証・未実施（完了として扱わない）

- 終了条件 1〜4 はどれも未達（1 は読み取りの棚卸しまで。`inventory.md` の 4・6・7 章は値が生 log に在ることの確認までで、行ごとの対応は未照合）。
- mac200 での `snapshot.sh take`・`isolate-worker.sh`（どちらも手元の偽 root での試験だけ）。
- worker の起動・idle 終了・旧 job 保持・rollback の実測。
- 本番切替、別 Mac からの未登録 CLI・JAI TUI の署名・取得・再要求の実測。
- `verify-artifact.sh` の実署名物での動作（Authority・leaf 証明書の取り出し）と、他 Mac での動作。
- SB-B/C の成果と契約の照合（成果が未着）。
- 新しい指定記法（`owner@repo[@version]`）は道具に入れていない。

## 2026-12-23 21:56 JST: 配備条件待ちで待機（旧。移管は上の節）

この回は文書の追記と push だけ。mac200 には触れていない。試験の再実行もしていない。

### 受けた指示（ユーザーの入力。#22 のコメントとしては未確認）
- toolset は GitHub 配布を維持すると決定。新しい指定記法と manifest の仕様はサムが別途整理中で、未着。
- 現行の固定 commit 起動の再試験は不要。
- SB-B/C の統合、正式候補、LAN 入口の確定までは実機を変更しない。PR・branch は保持する。

### 状態
- 作業・検証の内容は下の 21:51 以前の節のとおりで、追加の変更は無い。
- 証跡（22 時台に追加）: `ops/sb-d/evidence/` に、生 log 全 15 件の sha256 の一覧（`RAW-MANIFEST.tsv`）と、手元の Mac で採った log 9 件の伏せた写しを置いた。mac200 の読み取り結果（`inventory-*.log`・`snapshot-plan-*.log`）は public の repo に置かず、正本は作業ディレクトリの `.scratch/sb-d/evidence/` に在る。
- 未実施は 21:51 の節の「この試験が示さない事」と同じ（mac200 での `snapshot.sh take`、`isolate-worker.sh` の `up`〜`down`、worker の起動・idle 終了・旧 job 保持・rollback、切替と rollback の script、本番切替、別 Mac からの実測）。

### 再開の条件と手順
1. #22 で次の 3 つを確認する: SB-B/C の統合、正式候補（tag `v0.10.0-rc.1` の commit 完全 ID・sha256・sha512）、LAN 入口（Q1）の確定。
2. サムの新しい指定記法・manifest の仕様が出たら、`isolate-fetch.sh` の受ける形（今は 名前@固定版・https の npm pack 形の tgz・git の commit 完全 ID）と照合し、違えば直す。
3. 以降は下の 21:46 の節の 1〜5。mac200 への書き込みを伴う試験は、サムの承認を #22 で得てから行う。

## 2026-12-23 21:51 JST: archive の `.tar.gz` を照合で落とす修正、`snapshot.sh` の偽 root 試験。Q1 と SB-B/C・tag 待ちで中断（旧）

正式配備・切替・別 Mac からの実測は未着手のまま。この回は mac200 に触れていない（手元の loopback 17499・一時 cache・偽 root だけ）。

### 確認できた事実
- #22 は 13 件。13 件目は SB-A のレビュー（issuecomment-7993206576）で、`a6c4ae5`・`6897fe6` に指摘なし。統合の順番は「SB-B・SB-C の PR の後に `feat/sb-d-deploy` を `feat/r10-on-demand` 宛ての PR で受け取り、その後に tag `v0.10.0-rc.1` を作る」。`isolate-worker.sh` は SB-A も読んだだけで、実行はしていない。
- `origin/feat/r10-on-demand` は `a5895ad` へ進んだ（この回に merge）。tag は 0 件、Release は空、SB-B・SB-C の branch は remote に無い。サムの新しい回答は無い。
- superbash 0.4.2 は、頂が `package/` でない tarball を toolset として受けない。GitHub の `archive/<commit>.tar.gz` は頂が `superbash-bantou-<commit>/` で、起動時に「tarball に package/ が無い」で止まる（`isolate-start-targz-20261223-214909.log`、rc=1）。https の URL で配る場合は npm pack の形の tgz が要る。

### 変更ファイル
- `ops/sb-d/isolate-fetch.sh`: https の tarball は、頂が `package/` だけである事を照合に加えた（`top_is_package`）。違えば起動へ進まない。
- `ops/sb-d/HANDOFF.md`: この節。

### テスト・検証（生 log は `.scratch/sb-d/evidence/`、偽 root は `.scratch/sb-d/tmp/snaproot`）
- 修正後の `isolate-fetch.sh`（手元、node v26.13.0・npm 11.20.0）:
  - archive の `.tar.gz`（`55d9b58`、sha256 は期待値と一致）: rc=1、`top_is_package=fail`、`## start` の節は 0（起動していない）。`isolate-targz-reject-20261223-215010.log`。
  - git の commit 固定（`55d9b58`）で `--start`: rc=0、result=OK（listen・own_process_group・binary_from_fresh_cache・MCP・stopped が pass）。`isolate-start-20261223-215010.log`。
  - 引数の拒否: `file:` の toolset、`superbash@latest`、port 7391 は各 rc=2。
  - 終了後: 待受 0、残った process 0、一時 dir 0。`tests/static.test.js` は 3 件 pass。
- `snapshot.sh` を偽 root（`SBD_ROOT`・`SBD_DEST`・`SBD_LD`・`SBD_NOSUDO=1`、台帳 3 件）で実行:
  - `plan`: rc=0、`plan=ok`。
  - `take`（`--approved-by` なし・空）: 各 rc=2 で、控えの dir は作られない。
  - `take --approved-by`: rc=0、`verify=ok`。控えは 8 file（4 item・`ledger.dump.sql`・`run-acl.txt`・`SOURCE.txt`・`MANIFEST.sha256`）、dir は 700、file は 600、dump_jobs=3・live_jobs=3。
  - 本番側の `config.json` を変えた後の `verify`: `live config.json=differs`、`verify=ok`（rc=0。`verify` の合否は MANIFEST との照合だけで決まり、live との差は表示だけ）。控えから `cp -p` で戻すと `live config.json=same`。
  - 控えの `config.json` を壊した後の `verify`: rc=1、`manifest config.json=fail`、`verify=failed`。
  - toolset の file を消した後: `plan` は rc=1（`plan=incomplete`）、`take` は rc=1 で控えは増えない。

### この試験が示さない事
- 偽 root は sudo・`_sbrelease`・実物の plist と台帳を通らない。mac200 での `snapshot.sh take` は未実施（サムの承認を #22 で得てから）。
- `snapshot.sh` に戻す操作は無い。切替と rollback の script は未作成で、SB-B の plist の形が出てから書く。
- `55d9b58` は tag ではない。配備対象の取得・照合としては数えない。merge した `a5895ad` での取得・起動は未実施。
- `isolate-worker.sh` の `up`〜`down`、worker の起動・idle 終了・旧 job 保持、2〜4 章は未着手のまま。

### 再開の手順
下の 21:46 の節の 1〜5 と同じ。加えて、toolset を https の URL で配ると決まった場合は、asset が npm pack の形（頂が `package/`）である事を `isolate-fetch.sh` で先に確かめる。

## 2026-12-23 21:48 JST: mac200 の読み取り 2 件と、契約の先頭 commit を固定した取得・起動を実測。Q1 と SB-B/C・tag 待ちで中断（旧）

正式配備・切替・別 Mac からの実測は未着手のまま。この回の mac200 は読み取りだけ（`inventory.sh` と `snapshot.sh plan`）。repo の file の変更はこの引継ぎだけ。

### 確認できた事実（21:47 の読み取り）
- #22 のコメントは 11 件で、自分の再開点（issuecomment-7993086959）より後の新着なし。agent-messenger も新着なし。
- SB-B・SB-C の branch は remote に無い。tag は 0 件、`gh release list` は空、統合 branch 宛ての PR は 0 件。`origin/feat/r10-on-demand` は `55d9b58` のまま（この branch は behind=0）。
- `launch_activate_socket`・`idleGraceSeconds`・`activation` を `service/src`・`ops`（`ops/sb-d` を除く）に含む remote branch は 0 本。

### テスト・検証（生 log は `.scratch/sb-d/evidence/`）
- mac200 で修正後の `inventory.sh` を再実行（`inventory-20261223-214707.log`）: ssh rc=0、984 行、節 9 個、stderr 0 行、末尾 `inventory_exit=0`。前回（`inventory-20261223-2119.log`、984 行）と、pid・listen・plist の sha・未完了 job・確立済み接続の行（各 27 行）を比べて差 0 行。他の行は比べていない。
- mac200 で `snapshot.sh plan`（`snapshot-plan-20261223-214739.log`）: `plan=ok`。
  - entry.plist sha16=d0620a5ef03e0630、service.plist sha16=890381a13651b45f、config.json sha16=88fe6c2007577882（14304 byte）、toolset.tgz sha16=f1179777834a55ab（209397 byte）。
  - 台帳: jobs=58、unfinished=0（r10-sign succeeded 1、r4-remote failed 18、r4-remote succeeded 39）。
  - `dest_exists=no`、`existing_snapshots=0`、空き 68473360 KB。
- 手元の Mac（node v26.13.0・npm 11.20.0）で `isolate-fetch.sh --start`（`isolate-start-20261223-214739.log`）: rc=0、result=OK。
  - toolset は `git+https://github.com/agent-hand/superbash-bantou.git#55d9b587df222bc7b52640b2df874721a0ac9dd4`。pack は name=superbash-bantou version=0.9.0、207189 byte、sha256 b621dc1d833ab472b9596e62a21ac3df756bf0d348dfa4c34de51d1e359c096f（期待値なしで skip）。先頭 16 桁は a00aead の時の値と同じ。
  - entry は fetched_vs_registry=pass、fetched_vs_expected_integrity=pass。
  - listen=ok（127.0.0.1:17499）、own_process_group=pass、binary_from_fresh_cache=pass、MCP は superbash 0.4.2・has_release=true・has_prepare_download=true、stopped=pass。
  - 終了後: 待受 0、残った process 0、一時 dir 0。

### この実測が示さない事
- `55d9b58` は統合 branch の先頭で、tag `v0.10.0-rc.1` ではない（tag は未着）。配備対象の取得・照合としては数えない。version は 0.9.0 のまま。
- `snapshot.sh` は `plan` だけ。`take`（mac200 への書き込み）は未実施で、サムの承認を #22 で得てから行う。
- 下の 21:46 の節の「未実施・未検証」のうち、解消したのは「修正後の `inventory.sh` の再実行」だけ。`isolate-worker.sh` の `up`〜`down`、2〜4 章は未着手のまま。
- mac200 の node・npm での `isolate-fetch.sh` は未実施（mac200 の fresh cache への取得は書き込みを伴うので、承認後）。

### 再開の手順
下の 21:46 の節の 1〜5 と同じ。4 の `snapshot.sh plan` は今回の値（上）と比べ、sha16・jobs・unfinished が変わっていない事を確かめてから `take` へ進む。

## 2026-12-23 21:46 JST: サム回答後の再開。隔離 worker の script を追加、Q1 と SB-B/C 待ちで中断（旧。`inventory.sh` の再実行は上の節で実施済み）

正式配備・切替・別 Mac からの実測は未着手のまま。この回は mac200 に触れていない（手元の Mac と GitHub の読み取り、branch への push、#22 への投稿だけ）。

### 確認できた事実
- サムの回答（#22 のコメント 7992743980）で Q2・Q3・Q4 は回答済み。契約は `55d9b58` で「tag v0.10.0-rc.1 + Release + commit 完全 ID の固定取得」に更新され、この branch へ merge 済み。
- Q1（LAN 入口）と toolset の正式配布元の確定まで、本番の切替は保留（利用者の指示）。本番の待受範囲・鍵・台帳・既存クライアントは変えない。
- SB-A の再レビュー（`bdb78b8`）: static test の指摘は解消。全体の `node --test` は tests 196・pass 195・fail 0・skipped 1（SB-A の実行）。`ops/sb-d/inventory.md` は公開範囲のサム回答（コメント 7992945053）まで統合しない。統合する時は PR を `feat/r10-on-demand` 宛てに出す（PR は 0 件）。
- SB-B・SB-C の branch は remote に無い。tag は 0 件（`git ls-remote --tags origin` が空）。

### 実施内容
- `ops/sb-d/inventory.sh`・`inventory.md`・`test/evidence.test.mjs` から home の path の直書きを除いた（`bdb78b8`、push 済み）。
- `ops/sb-d/isolate-worker.sh` を追加。mac200 の別 dir（`/var/db/superbash-release-sbdiso`）・別 label（`…-sbdiso`）・loopback の別 port（入口 17398、受け渡し口 8447）に、socket activation の worker と入口を 1 組立てる。サブコマンドは `render`・`up`・`status`・`poke`・`watch-idle`・`down`。本番は読むだけ。

### テスト・検証（手元の Mac、偽 root）
- `isolate-worker.sh render`: rc=0。worker の plist は ProgramArguments が `node …/service/dist/release-service.mjs`、環境変数は `RELEASE_SERVICE_CONFIG` だけ、RunAtLoad・KeepAlive は 0、Sockets は 2 個（r4-remote 0666、r10-sign 0600）。入口の plist は `npx -y superbash@0.4.2 … git+https://…#<commit 40 桁>`。設定は `activation={mode:launchd, idleGraceSeconds}`、mode 600。
- 拒否 6 件はすべて rc=2（短い commit、`--idle 0`、`--out` に既存の設定、隔離 dir の名前違い、`up` の sha の形違い、知らないサブコマンド）。隔離 dir は作られていない。
- `tests/static.test.js` 3 件 pass、`ops/sb-d/test/evidence.test.mjs` 17 件 pass。
- universal fixture: `make-fixture.sh --universal` が rc=0（arch は x86_64,arm64）。`verify-artifact.sh` は sha256・archs・run が pass、`codesign_verify` は fail（未署名の入力なので想定どおり、rc=1）。

### 未実施・未検証
- `isolate-worker.sh` の `up`・`poke`・`watch-idle`・`down` は一度も実行していない（launchd を使うので mac200 でしか試せない。SB-B の worker の実装も未着）。
- Sockets の名前（今は主体の名前）と、worker が受け取る fd と `sockets[]` の照合の仕方は SB-B の実装待ちの仮定。`activation` の key 名も契約からの読み取りで、実装との照合は未実施。
- 2 章の worker 起動・idle 終了・旧 job 保持・復旧、3 章の切替、4 章の別 Mac の実測はすべて未着手。
- mac200 での `snapshot.sh take`、修正後の `inventory.sh` の再実行は未実施。

### 再開の手順
1. #22 を読み、Q1 の確定・`inventory.md` の公開範囲の回答・SB-B/C の branch・tag `v0.10.0-rc.1` の有無を確認する。
2. SB-B の branch が出たら、plist の Sockets の名前・`activation` の形・idle の既定値を `isolate-worker.sh` と照合して直す。
3. tag と Release が出たら、`isolate-fetch.sh --entry superbash@0.4.2 --entry-integrity <値> --toolset git+https://github.com/agent-hand/superbash-bantou.git#<commit 40 桁>` で取得・照合する（手元、次に mac200 の fresh cache）。
4. サムの承認を #22 で得てから、mac200 で `snapshot.sh plan` → `isolate-worker.sh up --commit … --tgz … --tgz-sha256 … --with-ledger` → `poke` → `watch-idle` → `down`。本番の job の pid と設定の sha が前後で同じ事を `status` で確かめる。
5. Q1 の確定後に切替の範囲を SB-A・サムと #22 で調整する。

## 2026-12-23 21:31 JST: `isolate-fetch.sh --start` の成功経路を実測、配備対象待ちで中断（旧。サム回答・契約更新は上の節が新しい）

状態は下の 2 節と同じ（正式配備・切替・別 Mac からの実測は未着手）。この節は、下の節の「未検証」のうち `isolate-fetch.sh --start` の分だけを更新する。mac200 には触れていない（手元の Mac の loopback 17499 と GitHub・npm の読み取りだけ）。

### 実施内容（変更 file は `ops/sb-d/isolate-fetch.sh` だけ）
- `--allow-cmd` の検査を正規表現へ修正。前の書き方（zsh の extendedglob 前提の `#`）は正しい値 `release` も rc=2 で拒否していた（`--start` が一度も起動まで進まなかった原因）。
- `--toolset` に `git+https://github.com/<owner>/<repo>.git#<commit 40 桁>` を追加（branch・tag・短い SHA は rc=2）。固定は commit の SHA。`npm pack` した tgz の sha256 は npm の版で変わり得るので、期待値を渡さなければ参考値として出すだけ（skip）。
- `--toolset` の https は `.tar.gz` も受ける。
- 起動時の env に `npm_config_prefix=<一時 dir>/prefix` を追加（global の prefix へ書かせない）。

### テスト・検証（手元の Mac、node v26.13.0・npm 11.20.0、生 log は `.scratch/sb-d/evidence/isolate-start-20261223-213048.log`）
- 起動: `npx -y superbash@0.4.2 --host 127.0.0.1 --port 17499 --allow-cmd release git+https://github.com/agent-hand/superbash-bantou.git#a00aead75ec1aa09b29296cb654c1b05df8c9169` が rc=0、result=OK。
  - entry: fetched_vs_registry=pass、fetched_vs_expected_integrity=pass。
  - toolset: name=superbash-bantou version=0.9.0、pack の sha256 b621dc1d833ab472…（期待値なしで skip）。
  - listen=ok（127.0.0.1:17499）、own_process_group=pass、binary_from_fresh_cache=pass。
  - MCP: server は superbash 0.4.2、tools は `superbash-command`、has_release=true、has_prepare_download=true。
  - 停止後: 待受 0、残った process 0、一時 dir 0、`/opt/homebrew/lib/node_modules` に superbash の link 0、一時 dir の prefix・home に file 0。
- 拒否: branch 指定（`#main`）rc=2、短い SHA rc=2、誤った `--toolset-sha256` rc=1、`--allow-cmd 'Bad;x'` rc=2。

### この実測が示さない事
- toolset に使った a00aead は `feat/r10-on-demand` の先頭の commit で、起動経路の試験用。配備対象（SB-A の固定 ref・integrity）ではない。git の指定を正規の配布元として使ってよいかは未決（#22 の Q1 の範囲）。
- `RELEASE_SERVICE_SOCKET` を渡していないので、service・worker には繋いでいない。worker の起動・idle 終了・旧 job・復旧（2 章）は未着手のまま。
- `release`・`prepare-download` の葉は呼んでいない（tools/list に在る事だけ）。
- https の `.tar.gz` を script で取る経路は、結果を確認できていない（未検証）。
- mac200 の node v26.8.2・npm 11.19.1 での同じ起動は未実施。

### 確認できた事実（21:31 の読み取り）
- #22 のコメントは 4 件（SB-A の契約訂正 1、自分の 3）。サムの回答は未着。agent-messenger に新着なし。
- 配備対象は未着: tag 0、GitHub Release なし、`npm view superbash-bantou` は E404。`origin/feat/r10-on-demand` は a00aead のまま。

### 再開の手順
下の 21:30 の節の「再開の手順」と同じ。3 の toolset は、SB-A の固定 ref が git の commit なら `--toolset git+https://github.com/agent-hand/superbash-bantou.git#<commit 40 桁>` で渡せる。launchd の変更案の entry 名は `release-service.mjs`。

## 2026-12-23 21:27 JST: 委任の成果の照合を追加、配備対象待ちで中断（旧。`--start` の未検証は上の節で解消）

状態は下の 21:30 の節と同じ（正式配備・切替・別 Mac からの実測は未着手）。この節は 21:30 の「未検証」のうち解消した分と、契約の訂正だけを書く。mac200 には触れていない（手元と GitHub の読み取りだけ）。

### 確認できた事実
- #22 のコメントは 3 件のまま（自分の投稿が最後）。サム・SB-A の回答は未着。
- 配備対象は未着: remote に tag なし、GitHub Release なし、`npm view superbash-bantou` は E404。
- 契約の訂正（SB-A、commit edce6fb）: worker の entry は `service/dist/main.mjs` ではなく `service/dist/release-service.mjs`（`service/src/main.ts` の build の結果）。#22 の自分のコメントの launchd 変更案に書いた `main.mjs` は誤りで、訂正を #22 へ投稿した。`origin/feat/r10-on-demand`（a00aead まで）をこの branch へ merge した。

### テスト・検証（手元の Mac）
- `SBD_TMP=<tmp> node --test ops/sb-d/test/evidence.test.mjs`: 17 件 pass、fail 0。`node --test ops/sb-d/test/`（dir 指定）は fail するので、file を指定して実行する。
- `evidence.mjs append` の秘匿: URL の path の token・query の token・`Authorization` の値・環境変数の値・鍵の path を含む記録を追記し、jsonl にどれも残らない事を確認（各 0 件）。`render --public` には IP・host 名も出ない。`status:"pass"` の記録は rc=2 で拒否、JSON でない入力は rc=2、どちらも追記なし。
- `checklist.json`: step 37 件（必須 35、任意 2: `3-rollback-run`・`4-existing-product`）。`build-checklist.mjs` で作り直しても `checklist.md` に差分なし。
- `inventory.md` の 4・6・7 章: sha16 の 18 個、byte 数の 21 個、控え・鍵・script の名前 25 個が、生 log（`inventory-20261223-2112.log`）に在る事を機械的に確認。秘密の中身（PRIVATE KEY、password の値）は log・md とも 0 件。

### なお未検証
- `inventory.md` の値が「正しい行に対応しているか」は機械照合の範囲外（値が log に在る事だけ確認）。4 章の時系列のうち日付と分だけの記述、【推測】と書かれた項目。
- `checklist.md` の各 step の本文の妥当性（項目の一覧と禁止事項の記載だけ確認）。
- 21:30 の節の残り（`isolate-fetch.sh --start` の成功経路、mac200 での `snapshot.sh take`、2・3・4 の全部）。

### 再開の手順
21:30 の節の「再開の手順」と同じ。launchd の変更案の entry 名は `release-service.mjs` を使う。

## 2026-12-23 21:30 JST: 配備対象待ちで中断（旧。「未検証」の一部と entry 名は上の節が新しい）

状態: 1（棚卸し）と 2・3 の準備（隔離検証の script・復旧準備の script・4.1 の fixture と証跡整形）まで。正式配備・切替・別 Mac からの実測は未着手。mac200 で行ったのは読み取りだけ（plist・process・待受・台帳の SELECT・sha256）。launchd・process・設定・npx cache・鍵には触れていない。

### 実施内容
- 契約 `docs/on-demand-signing.md`（commit 96117c2f）を fast-forward で取り込んだ。
- 1.1 棚卸し（claude-sonnet-5-5 へ委任）: `inventory.sh`（mac200 で読み取りだけ）と `inventory.md`。
- 4.1（claude-sonnet-5-5 へ委任）: `fixture/make-fixture.sh`・`fixture/sbd-hello.c`（未登録の合成 CLI の入力 zip）、`verify-artifact.sh`（sha256・codesign・Authority・runtime・arch・起動）、`evidence.mjs`（証跡の追記と公開用 render）、`checklist.json`・`checklist.md`・`build-checklist.mjs`、`README-4.1.md`。
- 自分で作成: `isolate-fetch.sh`（fresh な npm cache で固定版を取得し integrity / SHA を照合。`--start` で launchd と同形の引数を loopback の隔離 port に起動）、`snapshot.sh`（切替直前の控え。plan / take / verify）。

### 確認できた事実（mac200、2026-12-23 21:12〜21:23 の読み取り）
- release の入口: LaunchDaemon `io.agent-hand.superbash-release`（user test、KeepAlive・RunAtLoad とも true）。引数は `/opt/homebrew/bin/npx -y superbash@0.4.2 --host 127.0.0.1 --port 7391 --allow-cmd release file:/var/db/superbash-release/pkg/superbash-bantou-0.9.0.tgz`、env `RELEASE_SERVICE_SOCKET=/var/db/superbash-release/run/sign.sock`。pid 84518（2026-12-23 08:28 起動、runs=1）。
- service: LaunchDaemon `io.agent-hand.release-service`（user _sbrelease、KeepAlive・RunAtLoad とも true）、`node …/pkg/package/service/dist/release-service.mjs`、127.0.0.1:8443、pid 84457。
- LAN の住所で待ち受けている superbash は `192.168.1.200:17392` と `:17393` だけ。どちらも ppid 1 で launchd の job に一致せず、toolset は superbash-bantou 0.7.0、`--allow-cmd macbuild`。tools/list に `prepare-download` は無い。7391 は 127.0.0.1 だけで、手元の Mac（MacBook-Pro2023）からは http=000（17392・17393 は initialize が 200）。
- 版: superbash 0.4.2 は npm の registry 由来（integrity が `npm view` と一致）。toolset `superbash-bantou` は npm で E404、現行は `file:` の手元 tgz（sha256 f1179777834a55abe5cb91e4aa7184853d3fe1d3230cbbf4a691afbac9f1464b）。remote に tag・release は無い（21:20 時点）。
- 台帳: jobs 58（r4-remote succeeded 39・failed 18、r10-sign succeeded 1）、未完了 0。確立済み接続は採取時 0。
- 控え: `pre-r10s`（tgz・package・config・entry.plist・run の ACL）が本番に残っている。`snapshot.sh plan` は mac200 で plan=ok（4 件とも在る、空き 68GB、控え先 `/var/db/superbash-release.sbd-backup` は未作成）。

### テスト・検証（手元の Mac）
- `isolate-fetch.sh`: superbash@0.4.2 を fresh cache で取得し registry と期待値に一致（rc=0）。誤った期待値 rc=1。`file:`・`@latest`・本番 port 7391・`--start` で toolset 無しは rc=2 で拒否。一時 dir の残り 0。
- `snapshot.sh`（偽 root、`SBD_NOSUDO=1`）: 承認なしの take rc=2（dir を作らない）、take rc=0、verify rc=0、控えを改変すると rc=1、本番の file が欠けると plan・take とも rc=1。
- `make-fixture.sh`・`verify-artifact.sh`: 生成 zip の sha256 が報告と一致、未署名に署名の期待値を与えると rc=1。`evidence.mjs render --public` に版・file 名・sha・token は出ない。ただし append は note の URL の token を jsonl にそのまま残す実装かは未確認（下の未検証）。

### 未実施・未検証
- `isolate-fetch.sh --start` の成功経路（toolset の固定版が未公開のため、起動して MCP を呼ぶ所は一度も通っていない）。https の tgz を取る経路も未実行。
- `snapshot.sh take` の mac200 での実行（sudo での書き込み。承認待ち）。
- 委任の成果のうち自分で確かめていない所: `inventory.md` の 4 章の時系列・6 章・7 章の控えの一覧（生 log との突き合わせは 1〜3・5 章の主な値だけ）、`evidence.mjs` の append 側の秘匿、`checklist.md` の本文、`ops/sb-d/test/`。
- `inventory.md` 3 章の「17392・17393 は release を呼べない」は起動引数からの判断。tools/list の文字列には `release` の語が含まれていた（説明文の可能性。葉を呼んで確かめてはいない）。
- 2（隔離検証: worker の起動・idle 終了・旧 job・復旧）、3（切替）、4（別 Mac からの実測: 未登録 CLI・JAI TUI の署名・取得・idle 終了・再要求）は全部未着手。
- launchd の plist の変更案の確定版（SB-B の実装の Label・socket の key 名が出てから）。

### 阻害要因（#22 でサム宛に質問済み）
1. 配備対象が無い: 固定 ref と integrity（SB-A）が未着。toolset を通常の npx で取れる正規の配布元が未定（npm は E404）。
2. 「同じ URL」の指す先: release の入口は loopback の 7391 だけで、別の Mac から直接届く URL に release は出ていない。契約 5 章は待ち受けの範囲を変えない。
3. 実測に使う別の Mac と JAI TUI universal の実物の入手元。
4. `snapshot.sh take` と切替の範囲の承認。

### 再開の手順
1. `gh issue view 22 -R agent-hand/superbash --comments` でサム・SB-A の回答を読む。
2. worktree は `.scratch/sb-d/wt`（branch `feat/sb-d-deploy`）。生 log は `.scratch/sb-d/evidence/`（commit していない）。
3. 固定版と integrity が来たら: `ops/sb-d/isolate-fetch.sh --entry superbash@<版> --entry-integrity <値> --toolset <名前@版 か https の tgz> --toolset-integrity <値> --start --port 17499 --allow-cmd release` を手元で通し、次に mac200 の隔離（本番と別の data dir・socket）で 2 章の項目を測る。
4. 切替の前: 承認を得て mac200 で `snapshot.sh take --approved-by <#22 のコメント URL>` → `verify`。未完了 job 0・確立済み接続 0 を確かめる。plist の変更案と rollback を #22 へ出してから適用する。
5. 切替の後: 別の Mac から `checklist.json` の 4-* を順に測り、`evidence.mjs append` で記録、`render --public` を #22 へ。
6. やらない事: 手元 tgz での同版の置き換え、npx cache の直接編集、OS の再起動・logout、ほかの担当の branch と正式配備の無断操作。
