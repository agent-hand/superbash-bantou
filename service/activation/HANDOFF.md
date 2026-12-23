# SB-B 引継ぎ（agent-hand/superbash#24）

## 2026-12-23 追記（3 回目）: PR #29 は merge 済み（SB-B。最新。担当範囲は完了）

この追記の commit は PR #29 の merge の後に `feat/sb-b-worker` へ足した物で、統合先 `feat/r10-on-demand` には入っていない（取り込むかは SB-A が決める）。

### 確認できた事実

- PR #29 は MERGED（`mergedAt` 2026-12-23T13:58:47Z、merge commit `219a1cc`、head `1eddf14`）。統合先の log には `67ef3c8`（SB-B の worker の merge）、`67eee33`（合流後の dist の作り直し）、`219a1cc`（引継ぎの追記の merge）、`d580f03`（起動元 release-activate を契約へ入れる）、`a673a71`（版 0.10.0-rc.1）が在る。
- PR #29 の CI: macos は run 51348173730 が pass（2m26s）、run 51348158069 は pending のまま。linux は 2 run とも fail（前の節のとおり `git diff --exit-code`、差分は `service/dist/release-service.mjs` だけ）。
- 手元の macOS（node v24.16.0、arm64）で `1eddf14` を別 dir（`/tmp/sbb-build/ci-mac`）へ書き出し、`npm ci`・`npm run build`・`node --test` を行った。全体 1 回目は tests 192・pass 190・fail 1・skipped 1。落ちたのは `tests/release-bundle.test.js:94`「梱包: 2 つの app の dmg と…」で、job が `dmg-create` の段で failed（`error_code: signature-mismatch`、「dmg の梱包が失敗（dmg-create）」）。その file だけの再実行は書き出し先・worktree とも 3 回ずつ 4 件通過、全体の再実行 2 回は pass 191・fail 0・skipped 1。
- 基点 `a00aead` を同じ手順で書き出した全体 1 回は tests 179・pass 178・fail 0・skipped 1。
- SB-B の変更 file（`git diff --name-only a00aead 1eddf14` の 16 file）に梱包の code と test は無い。
- 自分の残留 process は無い。

### 未検証・残件

- 梱包の test が全体実行で 1 回だけ落ちた原因。再現は 1/3 回で、基点では 1 回しか回していないので、この変更と無関係とは言い切れない。落ちた時は CI 待ちの別 command が並行していたが、関係は確かめていない。log は `/tmp/sbb-build/ci-mac-test.log`（手元だけ）。
- 統合先 `a673a71` の CI の合否は見ていない（SB-A の範囲）。
- 前の節・その前の節の未検証（system domain での権限分離、idle 終了直後の再要求の約 5 秒の遅れ、keychain の施錠、idle 判定直後に始まった HTTP 転送の競合、SB-C の `receiver.activity()` と合わせた動作）は変わらず残る。

### 次に再開する手順

1. #24 と #21 の新しいコメントを読む。
2. `gh run list -R agent-hand/superbash-bantou --branch feat/r10-on-demand` で統合先の CI を見る。
3. 梱包の test の失敗を追うなら、`node --test` の全体を繰り返して `dmg-create` の失敗の stderr を取る。

## 2026-12-23 23:05 追記: PR #29 と CI の状況（SB-B。この節は merge の前の時点。最新は上の節）

PR: https://github.com/agent-hand/superbash-bantou/pull/29 （`feat/r10-on-demand` 宛て、実装の commit は `9e50ee7`、OPEN）。#24 に引継ぎのコメントを投稿済み。

### 確認できた事実

- PR #29 の CI の linux は失敗（2 run とも）。止まった step は `npm run build` の後の `git diff --exit-code` で、差分は `service/dist/release-service.mjs` の 1 file だけ。`npm test` の step は走っていない（skipped）。dist の作り直しは契約 7 章で SB-A だけの作業なので、この PR には入れていない。
- linux の test は docker（`node:22`、node v22.24.0、Linux aarch64）で `9e50ee7` を `npm ci`・`npm run build`・`node --test` して代わりに見た: tests 192・pass 140・fail 0・skipped 52。build で変わった file は `service/dist/release-service.mjs` だけ。worker の 13 件は pass 12・fail 0・skipped 1（skip は「ジョブの処理中は終わらず…」で、理由は署名が macOS だけ）。残留 process なし。下の節の「macOS 以外は skip の想定」は誤りで、linux でも cc があれば worker の test は走る。
- 統合先 `feat/r10-on-demand` の `a5895ad` の CI は linux・macos とも success。

### 未検証

- PR #29 の CI の macos。約 25 分待っても queued のままで、結果を取れていない。
- GitHub の runner（ubuntu-latest、x86_64）での linux の test。docker の aarch64 で見ただけ。

### 残作業（SB-A へ。下の節の 3 点に加えて）

- 統合の時に `npm run build` で `service/dist/release-service.mjs` を作り直す（linux の CI はそれで `git diff --exit-code` を通る見込み。未確認）。
- macos の CI の結果を `gh pr checks 29 -R agent-hand/superbash-bantou` で確認する。

## 2026-12-23 22:40 追記: 実装・隔離実証・独立レビューまで（SB-B。この節は 22:40 の時点。PR と CI の最新は上の節）

対象: #24（親 #10）。worktree `.scratch/sb-b/wt`、branch `feat/sb-b-worker`、基点は統合先 `feat/r10-on-demand` の `a5895ad`。PR は `feat/r10-on-demand` 宛て（番号は #24 のコメントに書く）。merge は SB-A だけが行う。

### 実施内容

- 管理設定の `activation: { mode: "launchd", idleGraceSeconds }`（`service/src/config.ts`）。無ければ従来の常駐のまま。activation の時は `sockets[].principal` が必須。
- 起動元 `service/activation/release-activate.c`: launchd の `Sockets`（名前 `release`）を受け取り、fd のまま worker へ渡して exec で入れ替わる。環境変数 `RELEASE_SERVICE_LISTEN_FDS`（1 行に `fd:path`、path は `getsockname` の値）を付ける。setuid しない。鍵・設定・台帳は読まない。
- `service/src/worker.ts`（新規）: 起動の形の判定、fd の一覧と `sockets[]` の照合、idle での終了 0、起動失敗の時に待ち受けを引き継いで `service-unavailable` を返してから終了 4。`main.ts` はこれを呼ぶだけにした。
- `app.ts`: `worker.lock`（別の SQLite file の排他）で同じ `dataDir` の二重起動を拒否。idle の判定（`runner.activity()`・`sockets.activity()`・`receiver.activity()`）。`receiver.activity` が無い間は `store.activity(at)` で代える。
- `server.ts`: 受け取った fd での待ち受け（unlink・chmod しない）と `activity()`。`runner.ts`: `activity()`。`store.ts`: `activity(at)` と、送信中の download の集合。
- test: `tests/release-worker.test.js`（10 件）、`tests/release-worker-fixture.test.js`（3 件）、fixture `tests/helpers/worker-fixture.js`・`tests/helpers/socket-holder.c`（launchd の代わりに socket を持ち続ける合成の起動元。fixture と結果の集計は claude-sonnet-5-5 が作り、SB-B が動かして確かめた）。
- 実機の下調べ `service/activation/launchd-spike.sh`（gui domain の一時 job。合成の設定と一時 dir だけ。終わりに bootout）。

### 確認できた事実

- `a5895ad` の上で `npm test`: tests 192・pass 191・fail 0・skipped 1（node v24.16.0、macOS）。終了後の残留 process なし。
- `tests/release-worker.test.js` を 5 回連続: 毎回 pass 10・fail 0（レビュー2 の修正後）。シナリオと fixture の 13 件を 10 回連続: 全件通過（レビュー2 の修正前の時点）。
- 合成の起動元（socket-holder）で確かめた事: 同時の要求で起動 1 回、終了の境目・直後の要求に次の起動が応える、受け渡しの期限内と job の処理中は終わらず完了後に終了 0、台帳と結果は次の起動で読める、権限・形の誤りの拒否、activation の無い設定での `service-unavailable`、起動元を通さない起動は socket を作らず終了 4、二重起動は動いている worker と台帳に触れず終了 4、fd の一覧が不正でも `service-unavailable` を返して終了 4（台帳は作らない）。
- 実物の launchd（gui domain、自分の user）: 要求の前は起動しない、1 回目の要求で起動（応答 407ms）、同時 3 要求で `runs = 1`、idle で `last exit code = 0`、再要求で `runs = 2`。idle 終了から約 5 秒後の再要求は応答に 5203ms、12 秒空けた時は 128ms。
- 独立レビュー 2 回。レビュー2（idle・競合・台帳・test）の指摘 4 件のうち、拒否の時間切れで応答の前に終了しうる点（`worker.ts`）と、2 つの口の受け付けを止める時刻のずれ（`app.ts`、`Promise.all` に変更）を修正。`serving` の残留の疑いは、`receiver.ts` が送信の成功で `download-served`、失敗で `download-aborted` を書くのを読んで不採用とした。
- `package.json`・`.manifest/`・dist・`docs/`・他担当の file は変えていない。追加した物に秘密・自分の home の path は無い（grep で 0 件）。

### 契約（`docs/on-demand-signing.md`）との差。SB-A の判断が要る

1. 2 章は `ProgramArguments` を「node と `release-service.mjs` だけ」とするが、この実装は先頭に `release-activate` が要る（node は launchd の socket を直接受け取れないため）。
2. 2 章は環境変数を `RELEASE_SERVICE_CONFIG` だけとするが、worker は起動元が付ける `RELEASE_SERVICE_LISTEN_FDS` を読む。plist に書く物は増えない。検証用の `RELEASE_SERVICE_IDLE_GRACE_MS`（猶予の上書き）もある。本番の plist には書かない物で、残すか消すかは未決。
3. `service/activation/` は `package.json` の `files` に無く、build もされない。配布物へ入れる方法（build・署名・配置先の持ち主と mode）は SB-A・SB-D の範囲。

### 未実施・未検証

- system domain の LaunchDaemon・署名専用の user（`UserName`）での起動。権限分離を保った実機の実証はしていない（gui domain・自分の user だけ）。mac200 は触っていない。
- 実物の launchd で、終了の境目に届いた接続を次の起動が拾う事（合成の起動元では確かめた。実物では境目を狙っていない）。
- idle 終了の直後の再要求が約 5 秒遅れる原因（launchd の再起動間隔の制限が仮説。未確定）。
- 終わる時に keychain が施錠済みである事（3 章）。idle の時は job が無いので工程は走っていないが、施錠の状態そのものは確かめていない。
- idle と判定した後、受け付けを止めるまでの間に始まった HTTP の転送を、止める前にもう一度 activity で確かめる処理は入れていない（レビュー2 の 1 番。止める時刻を揃えただけ）。この競合を踏む test も無い。
- 拒否の時間切れ（3 秒）、`activity()` が例外を投げた時、SIGKILL の後の lock の取り直しの test は無い。終了の競合の test は応答が返る事までで、どちらの起動が応えたかは区別していない。
- SB-C の `receiver.activity()`（`feat/sb-c-transfer`）と合わせた動作。統合の後は `store.activity` の代用を外せるはずだが、合わせて動かしていない。
- linux の CI での結果（worker の test は起動元の build が要るので、macOS 以外は skip の想定。CI では見ていない）。

### 残作業（SB-A へ）

1. 上の「契約との差」3 点の判断と、契約・`docs/release-service-ops.md` の書き換え。
2. SB-C と統合した後、`receiver.activity()` の経路で `tests/release-worker.test.js` を通し直す。
3. `release-activate` の build と配布、SB-D の plist（`Sockets` の名前は `release`、`RunAtLoad`・`KeepAlive` なし）への反映、実機での権限分離の実証。

### 再開の手順

1. #24 と PR のコメントを確認する。
2. `cd .scratch/sb-b/wt && git fetch origin && git status`。`npm ci` の後 `npm test`。
3. 実物の launchd で見る時: `cc -O2 -Wall -Wextra -o /tmp/sbb-build/release-activate service/activation/release-activate.c` の後、`GAP=12 bash service/activation/launchd-spike.sh "$PWD" /tmp/sbb-build/release-activate`。
