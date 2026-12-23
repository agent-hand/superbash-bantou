# SB-D 引継ぎ（agent-hand/superbash#22、branch `feat/sb-d-deploy`）

契約 7 章で SB-D が書いてよい所は `ops/` なので、引継ぎはこの file に置く（`docs/` は SB-A の持ち物。`docs/handoff-macbuild-sign-release.md` へは書いていない）。

## 2026-12-23 21:30 JST: 配備対象待ちで中断（最新）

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
