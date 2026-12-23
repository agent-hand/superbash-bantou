# 必要時起動の署名 worker: 共通契約（SB-A / agent-hand/superbash#21）

状態: 契約（固定）。実装は SB-B（#24）・SB-C（#23）、配備と実機受入は SB-D（#22）、統合と版は SB-A（#21）。
基点: `b5704cb0f8e33881e50ab59e9509188735947354`（`r10-remote-signing`）。統合先 `feat/r10-on-demand` を操作するのは SB-A だけ。
この文書と `docs/release-service.md` が食い違う所は、この文書が後の決定。変えたい時は #21 で SB-A へ依頼する（各担当が自分で書き換えない）。

## 1. 何を変え、何を変えないか

変える物は 1 つ: 署名の service を常時起動から、要求が来た時だけ起動して用が済めば終わる worker にする。常時起動するのは既存の MCP 入口（superbash）だけにする。

変えない物:

- `release` の葉 4 つ（`prepare-upload`・`submit`・`status`・`prepare-download`）の名前・引数・stdout の JSON・終了 code・`error_code`（`docs/release-service.md` 3〜6 章）。MCP の method・入口の URL と port・MCP の設定は足さない・変えない。
- 入口と worker の間の口: 入口の起動設定 `RELEASE_SERVICE_SOCKET` が指す Unix socket、1 行の JSON の要求 `{"v": 1, "op", "args"}` と 1 行の JSON の応答。主体は socket で決まり、引数では受けない。
- 受け渡し口: HTTPS の `PUT /u/<token>`・`GET /d/<token>`、token は期限つき・1 回限り、大きさと SHA-256 の照合、`tls`（`cert_pem`・`cert_sha256`）での接続先の固定。
- 署名の実行系（executors・keychain の helper・署名専用の user）、台帳（`ledger.sqlite`）、管理設定の既存の項目（`sockets`・`projects`・`policies`・`readAs`・`signing`・`upload`）。台帳の schema は足すだけで、既存の列・行を変えない・消さない。過去の job は読めるままにする。
- `submit` の `mode=publish` と登録済み製品の経路は消さない。ただし新しい推奨経路では必須にしない。

推奨経路（署名と結果の返却だけ）: `prepare-upload` → HTTP で PUT → `submit mode=verify` → `status` が `succeeded` → `prepare-download` → HTTP で GET → 大きさと SHA-256 を照合。配布は呼び出し元が行う。Git・製品の事前登録・ssh・port forward は要らない（未登録の製品は主体の固定ポリシー、`docs/release-service.md` 5.1）。

## 2. 起動の契約（SB-B が実装、SB-C・SB-D が前提にする）

第一候補は launchd の socket activation。実機で権限分離を保ったまま実証できなければ、別の方式へ進まず #24 / #21 で依頼者へ停止報告する（sudo・shell・許可の緩和で補わない）。

- **待ち受け**: 管理設定の `sockets[]` と同じ path・mode の Unix socket を、launchd（system domain の LaunchDaemon）が待ち受ける。worker が居ない間も socket は在り、入口の `connect` は通る。最初の接続で launchd が worker を起動する。`RunAtLoad`・`KeepAlive` は付けない。
- **worker の process**: 署名専用の user（`UserName`）で動く。`ProgramArguments` は固定で、root の持ち物の配置先にある 3 つの絶対 path だけ: 起動元 `release-activate`、node、`service/dist/release-service.mjs`（`service/src/main.ts` の build の結果）の順。plist に書く環境変数は `RELEASE_SERVICE_CONFIG` だけ。
  - 起動元（`service/activation/release-activate.c`）が要る理由: node は launchd の待ち受けている socket を直接受け取れない。起動元は plist の `Sockets` の名前 `release`（1 つ。中に `sockets[]` の socket を並べる）を受け取り、fd のまま次の program へ渡して exec で入れ替わる。setuid しない。鍵・管理設定・台帳を読まない。要求の側からは何も受け取らない。実行する物は symlink でない通常の file で、持ち主が root か自分、group・other が書けない物だけ。
  - `RELEASE_SERVICE_LISTEN_FDS`（1 行に `fd:path`）は起動元だけが付ける。plist にも管理設定にも書かない。worker はこれを管理設定の場所と同じ信頼の範囲の物として読み、`sockets[]` と過不足なく合わなければ起動を失敗にする。
  - `RELEASE_SERVICE_IDLE_GRACE_MS`（idle の猶予の上書き、100〜3600000 ms）は検証用。本番の plist には書かない。配備の点検で、実 process の環境変数名に無い事を確かめる。署名専用の user に npx・npm の取得・要求から来た引数や path・shell を渡さない。
- **管理設定の追加（省ける。追加は SB-B が `service/src/config.ts` に入れる）**: `activation: { "mode": "launchd", "idleGraceSeconds": <正の整数> }`。無い時は今の動作（自分で socket を作って待ち受け、終わらない）のまま。既存の config はそのまま読める。
- **主体の対応**: activation の時、worker は受け取った待ち受けの fd を `sockets[]` の path と照合し、その socket の `principal` として扱う。照合できない fd・足りない path・主体の無い socket は、黙って通さず起動を失敗にする（終了 4、理由を stderr に 1 行）。activation の時、worker は socket を unlink・chmod しない（launchd の物）。
- **唯一性**: worker は同時に 1 つ。launchd の job が 1 つである事に加え、`dataDir` の排他で二重起動を拒否する。同時に届いた要求は同じ worker が受ける。署名機の上の job は今までどおり直列。
- **起動時**: 今までどおり `runner.recover()` で中断した job を回復し、queued を続ける。自分の版（package の `version`）を stderr に 1 行出す。
- **明示の失敗**: 設定の誤り・鍵の helper の検査の失敗・台帳を開けない時は終了 4。入口の側は `service-unavailable`（終了 4）になる。プロトコルの `v` が違う要求は今までどおり `invalid-request`。

## 3. 生存と終了の契約（SB-B の idle 判定と SB-C の lease）

worker は次のどれかがある間は終わらない。全部が無い状態が `idleGraceSeconds` 続いたら、自分で閉じて終了 0 で終わる。猶予は、socket の接続と HTTP の要求の開始・終了の時刻、および定期の判定で busy の後に初めて静かだと見た時刻から測り、判定の間隔 1 つ分（猶予の 1/4、20 ms〜1 秒）を足して待つ。

| 生存の理由 | 出す側 | 形 |
|---|---|---|
| queued・実行中の job | SB-B（runner・store） | `runner.activity()` → `{ busy: boolean }` |
| 処理中の socket の要求 | SB-B（server） | `sockets.activity()` → `{ inflight: number }` |
| 進行中の HTTP（PUT・GET） | SB-C（receiver） | `receiver.activity()` の `inflight` |
| 未消費で期限内の upload・download の lease | SB-C（receiver） | `receiver.activity()` の `leaseUntil` |

SB-C が `startReceiver` の戻り値に足す関数（これが B と C の間の唯一の I/F）:

```ts
activity(): { inflight: number; leaseUntil: string | null }
```

- `inflight`: 受信・送信の途中の HTTP の要求の数（upload の `receiving` を含む）。
- `leaseUntil`: 状態が `pending` で期限前の upload・download のうち、最も遅い `expires_at`（`stamp()` と同じ形の文字列）。無ければ `null`。消費（確定・取得）・拒否・取消・期限切れで lease は外れる。期限を過ぎた物は数えない（sweep を待たない）。
- 台帳の読み出しは既存の `store.uploadsIn`・`store.downloadsIn` で足りる想定。`store.ts` に足す物が要るなら SB-C が #24 で SB-B へ依頼する。
- token・URL・socket の path・鍵の場所は、activity にも log にも載せない。
- 無通信のまま開いている HTTP の接続は 120 秒で切る（`service/src/receiver.ts` の `SOCKET_IDLE_MS`）。止まった送受信が `inflight` に残って worker を生かし続けないため。受信の途中なら upload は `rejected`、送信の途中なら `download-aborted` になり、取り直しは再発行。
- `close()` は 2 回呼んでも投げない。閉じた後の `activity()` は `{ inflight: 0, leaseUntil: null }`。

SB-B の側:

- `app.ts` が上の 3 つを見て idle を決める。終わる順は今の `close()` と同じ（socket → 受け渡し口 → runner → 台帳）。署名の途中では終わらない。終わる時は keychain が施錠済みである事。
- 終わりかけに届いた接続を落とさない事（launchd が次の worker を起動して受ける事）を実機で確かめる。確かめられなければ未検証として報告する。
- 受け渡し口の port は worker が居る間だけ開く。lease が無ければ送る物も取る物も無いので、これは正しい動作。受け渡し口を launchd の待ち受けにしない。
- `job` が `succeeded` になった後の `status`・`prepare-download` は、worker が終わっていても次の接続で起動して台帳から答える。

## 4. 入口の側の契約（SB-C）

- 葉は今までどおり socket へ 1 回たずねる。worker の起動を待つ間は応答が遅れるだけで、要求・応答の形は同じ。
- 再試行は上限つき: 接続できない（`ENOENT`・`ECONNREFUSED`）・応答の 1 行より前に切れた時だけ、全体の制限時間の中でやり直す。応答を 1 行受けたら、拒否でもやり直さない。制限時間を過ぎたら今までどおり `service-unavailable`（終了 4）。
- やり直しで二重にならない事: `submit` は同じ（製品・版・mode・入力）で同じ `job_id` を返す。`prepare-*` をやり直して余った lease は、期限で自然に外れる。
- 全体の制限時間は既定 30 秒。入口の起動設定 `RELEASE_SERVICE_WAIT_MS`（ms、100〜120000 の整数）でだけ変えられ、MCP の引数からは変えられない。無い・形が違う・範囲外の時は既定。
- socket の場所に socket でない物が在る時（設定の誤り）は、`ECONNREFUSED` でもやり直さずに終了 4（linux は通常の file への接続に `ECONNREFUSED` を返す）。
- `--allow-cmd` 無しの既存の入口・`release` を出していない入口の動作は変えない。

## 5. 安全の境界

- LAN: 入口の URL・port・待ち受けの範囲・認証の有無を変えない。受け渡し口は今の LAN の住所 1 つだけ（`0.0.0.0` で待ち受けない。管理設定の `upload.listen.host` が全 interface を指す値（`0.0.0.0`・`::`・空文字・数字だけの省略形）や、英数字と `.` `:` `%` `-` `_` 以外の字を含む値（全角の数字など）、IPv6 の address でないのに `:` や `%` を含む値（`::%` など）の時は、管理設定の検査で誤りにする）。外部へ公開しない。認証を足さない。
- 権限: 入口の user は署名の keychain と公開の資格を読めないまま。署名専用の user へ渡る物は、固定の起動引数と管理設定だけ。管理者権限・鍵の読み取り権を広げない。
- 鍵と台帳: 既存の署名専用 keychain・証明書・TLS の鍵・台帳を作り直さない・置き換えない。
- 公開: 新しい経路は `verify` と取得だけ。無断で `publish` しない。
- 禁止: force push、OS の再起動・logout、秘密の取得と転載、同じ版の上書き、npm の cache の直接編集。

## 6. 版と配布（SB-A が決め、SB-D が受け取る）

- 次の版の候補は `0.10.0-rc.1`。既に使われていれば正規の次の版にする。公開済みの版・tag・既存の候補を上書きしない。
- 正規の配布経路（2026-12-23 の決定、#21・#22）: GitHub の正式プレリリース tag `v0.10.0-rc.1`（未使用を確かめてから作る）と GitHub Release、および commit の完全な ID（40 桁）での固定取得。既存の GitHub の toolset 指定（`git+https://github.com/agent-hand/superbash-bantou.git#<commit 40 桁>`）を通常の npx で取得する。npm registry への新規 publish はしない。branch 名・短い ID・手元の tgz を配備の指定に使わない。
- プレリリースを作る条件: 全テストの通過、独立レビュー、秘密と非公開の成果物が混ざっていない事の確認。3 つを SB-A が確かめた後に SB-A が作る。
- `package.json` の `version`・`.manifest/toolconfig.json`・`tools/*/dist`・`service/dist`・build を触るのは SB-A だけ。SB-B・SB-C の PR に dist と版の変更を入れない（統合の時に SB-A が build し直し、dist の再現を確かめる）。
- SB-A は統合の後、固定 ref（commit の完全な ID と tag）と package の integrity（tarball の SHA-256・SHA-512）を #22 へ渡す。`npm pack` の tarball は pack する側の umask で file の権限が変わり、ハッシュも変わる（中身は同じ）。渡す値は umask 022 で作った tarball の値とし、umask に依らない中身の照合値（展開した dir で `find . -type f | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256`）を併せて渡す。SB-D は fresh な npm cache で正規の経路から取得し、その値と照合する。手元の tgz での同版の置き換えで完了扱いにしない。
- worker の配置先（root の持ち物）へ置く `service/dist` は、同じ固定版の package から取り出した物で、照合してから置く。
- 起動元は source（`service/activation/release-activate.c`）を package の `files` に入れて配る。binary は package に入れない。署名機の管理者が、同じ固定版の package から取り出した source を `cc -O2 -Wall -Wextra -o release-activate release-activate.c` で build し、root:wheel・755 で worker の配置先へ置く。source と置いた binary の SHA-256 を配備の証跡に残す。署名専用の user は build しない・書けない。
- 正式配備の完了は、SB-D の別の Mac からの実測（未登録の CLI と JAI TUI の実物）だけで決める。

## 7. 担当の境界と受け渡し

| 担当 | 書いてよい所 | branch |
|---|---|---|
| SB-A | この文書・`docs/`・`package.json`・`.manifest/`・build・dist・README | `feat/sb-a-contract`、`feat/r10-on-demand` |
| SB-B | `service/src/app.ts`・`main.ts`・`server.ts`・`runner.ts`・`store.ts`・`config.ts` の `activation`、activation の実装と fixture、その test | `feat/sb-b-worker` |
| SB-C | `tools/release/src`・`service/src/core.ts`・`receiver.ts`、その test | `feat/sb-c-transfer` |
| SB-D | `ops/` の配備・検証の script と fixture、実機の手順 | `feat/sb-d-deploy` |

- PR は `feat/r10-on-demand` 宛てに、担当ごとに独立して出す。本文に、実行した test と結果・実機で確かめた事・未検証を分けて書く。merge は SB-A だけが行う。
- ほかの担当の file を変えたい時は、その担当の Issue で依頼する。契約（この文書）を変えたい時は #21。
- 依存を待つだけになった担当は、成果を push し引継ぎを書いた上で閉じてよい。

## 8. 変更の記録

- 2026-12-23（SB-A、#21）: 統合の時に 2 章と 6 章を改めた。SB-B の実装（PR #29）との差 3 点の判断で、(1) `ProgramArguments` の先頭に起動元 `release-activate` を置く、(2) plist の環境変数は `RELEASE_SERVICE_CONFIG` だけのまま、`RELEASE_SERVICE_LISTEN_FDS` は起動元が付け、`RELEASE_SERVICE_IDLE_GRACE_MS` は検証用として残す、(3) 起動元は source を package で配り、署名機で管理者が build して root の持ち物として置く。system domain・署名専用の user での実機の実証は、この時点で未実施。
- 2026-12-23（SB-A、#21）: 独立レビューの指摘で 5 章と 6 章を改めた。(1) 受け渡し口の `upload.listen.host` が全 interface を指す値の時、管理設定の検査で誤りにする（それまでは文書だけの決まりで、code は検査していなかった）。(2) integrity は umask 022 の tarball の値とし、中身の照合値を併せて渡す。022・077 以外の umask と別の版の npm での値は未確認。
- 2026-12-23（SB-A、#21）: 独立レビューの指摘で改めた。(1) `upload.listen.host` に書ける字を英数字と `.` `:` `%` `-` `_` に限る（全角の数字の `0.0.0.0` が検査を通り、全 interface で待ち受けたため）。全 interface の address に解決される host 名は検査しない。(2) 3 章の idle の猶予は、busy の後で初めて静かだと見た時刻から測り、判定の間隔 1 つ分（猶予の 1/4、20 ms〜1 秒）を足して待つ。実際の終了は猶予より遅くなる側に倒れる（それまでは、最後に busy を見た時刻から測っており、実際の無活動が猶予より短いまま終わり得た）。終了の境目に届いた要求の test は固定の待ち時間で境目を狙う形のままで、境目に当たった事自体は観測していない。
- 2026-12-23（SB-A、#21）: 独立レビューの指摘で改めた。(1) `upload.listen.host` は、IPv6 の address でない値に `:` や `%` を書けない（`::%` が検査を通り、全 interface の IPv6 で待ち受けたため）。(2) 受け渡し口の HTTP の要求の開始と終了でも idle の猶予を測り直す（それまでは socket の接続だけで、定期の判定の間に始まって終わった HTTP の直後に終わり得た）。3 章の本文に猶予の測り方を書いた。前の記録の「遅くなる側に倒れる」は、この修正より前の HTTP には成り立っていなかった。定期の判定の間に始まって終わる job・lease は、間隔 1 つ分の上乗せだけで受けている。
