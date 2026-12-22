# リリースサービスの配置と最小権限（署名用 Mac）

状態: R4（agent-hand/superbash#16）の実機検証で使った配置の記録。契約は `release-service.md` が正本で、この文書は署名用 Mac の管理者が配置・点検・復旧する時の手順を書く。実機で確かめた事と、まだ確かめていない事を分けて書く。

## 1. OS の user を 2 つに分ける

| 役 | 動かす物 | 読める物 | 読めない物 |
|---|---|---|---|
| サービス用の user | 常駐サービス（受付・ジョブ台帳・署名・検証） | 管理設定、署名の keychain、受け渡し口の TLS の鍵、data | — |
| 入口用の user | superbash（MCP）と `release` の葉 | サービスの socket だけ | 管理設定、TLS の鍵、data、署名の keychain の file、公開の資格 |

- 2 つとも管理者ではない user にし、GUI の login をしない。どちらも LaunchDaemon（system domain）で起動し、`UserName` で user を決める。LaunchAgent（gui domain）は使わない。console に誰かが login している事を前提にしない。
- 入口用の user には署名の identity も `gh` などの公開の資格も置かない。入口の process の環境変数は `PATH`・`HOME`・`RELEASE_SERVICE_SOCKET` だけにする。
- build の script はどちらの user でも走らせない。サービスは受け付けた成果物の展開・検査・署名・検証・再梱包だけをする。

## 2. 置く物と mode

置き場は 1 つの root dir（例: `/var/db/superbash-release`）と、`/Library/LaunchDaemons` の plist 2 つだけ。

| path（root からの相対） | 持ち主 | mode | 中身 |
|---|---|---|---|
| `.` | サービス用 | 755 | — |
| `pkg/` | サービス用 | 755（中は誰でも読める） | toolset の tgz と、展開した package。秘密は置かない |
| `etc/` | サービス用 | 700 | `config.json`（600）、受け渡し口の TLS の証明書と鍵（鍵は 600） |
| `run/` | サービス用 | 700 と、入口用の user への ACL（`list,search` だけ） | サービスの Unix socket |
| `log/` | サービス用 | 700 | サービスの stdout・stderr |
| `data/` | サービス用 | サービスが作る | 受付の保管、ジョブの作業 dir、台帳（SQLite） |
| `entry/` | 入口用 | 700 | 入口の作業 dir と log |

- plist は root:wheel・644 で置き、`launchctl bootstrap system <plist>` で登録する。2 つとも `RunAtLoad` と `KeepAlive` を付ける。
- 入口は `--host 127.0.0.1` で待ち受け、`--allow-cmd release` で `release` の葉だけを出す。受け渡し口も loopback で待ち受ける。別マシンからは、既存の認可済みの運用層（実機検証では ssh の port 転送）を通す。外へ直接は開けない。
- toolset を手元の tgz で渡す時は `file:<絶対 path>` で渡す。入口の `--only-install` は global の prefix へ link しようとするので、管理者でない入口用の user では使わない（常駐の MCP の mode には要らない）。

## 3. 主体と製品の登録（`etc/config.json`）

- `sockets[]` の 1 件ごとに主体（`principal`）を決める。主体は MCP の引数では受け取らない。
- `projects.<名前>` に、受ける種類（`kinds`）・上限（`maxBytes`）・期待する arch・署名（`signing.method` と、要る時は `identity`・`identifier`）・主体ごとの権限（`grants`）・配布（`distribution`）を書く。
- 配る物の形は `projects.<名前>.output` で決める（省けば zip）。`format` は `zip`・`dmg`・`tar.gz`（`dmg` は `app-archive` だけ。`tar.gz` は `cli-archive` だけで、root の中身を頂に置く）、`name` は配る物の名前（`{version}` を版に置き換える。拡張子は `format` と同じ）、`volumeName` は dmg の volume の名前（省けば app の名前）。dmg は `hdiutil create`（UDZO）で作り、`hdiutil verify` の後、読み取り専用で mount した中身の署名をもう一度確かめる。Finder も GUI も使わない。
- 配布物を release の asset ではなく repository の branch の file として置く製品は、`distribution.release` の代わりに `distribution.files`（`repo`・`branch`・`dir`）を書く（片方だけ）。置く場所は `<dir>/<配る物の名前>`。同じ場所に物があれば照合だけで、上書きしない。検証の配布は `main`・`master` へ書かない。branch は先に作っておく（サービスは branch を作らない）。
- 権限は `upload`・`verify`・`publish` を別々に与える。検証だけの主体には `publish` を与えない。
- 署名方式は登録値だけで決まる。登録された方式の鍵が無ければ `signing-key-unavailable` で止まり、ほかの方式へは落ちない。
- 製品の違いは、この登録値だけで表す。共通の code には製品の名前を書かない。

## 4. 署名の keychain

- `adhoc` は鍵を使わない。keychain の用意は要らない。
- `self-signed` と Developer ID は、サービス用の user から、GUI の対話なしで identity を使える状態にしておく必要がある。identity は keychain の中だけに置き、設定・引数・出力・log には名前以外を書かない。Tauri の updater の鍵は Apple の code 署名の鍵とは別物で、同じ keychain・同じ設定の項目に混ぜない。
- **未検証**: 鍵を使う方式（`self-signed`・Developer ID）の、login なしでの署名は、実機ではまだ通していない。実機検証の時点で、署名用 Mac のサービス用の user には有効な codesigning identity が無かった。専用の keychain の作り方・解除の方法・`codesign` への許可の与え方は、鍵を置いて実機で通してから、この章に書く。

## 5. 配置の後の点検

1. `launchctl print system/<label>` で、2 つとも `state = running`、`username` が意図した user である事。
2. 入口の port と受け渡し口の port が loopback で待ち受けている事。
3. 入口用の user から、`etc/config.json`・TLS の鍵・`data/` が読めない事。
4. 入口用の user から、サービス用の user の `~/Library/Keychains` の中の file が読めない事。実機検証の Mac では、dir の一覧だけは group の権限で出来た（中に keychain の file は無く、書き込みは出来なかった）。鍵を置く前に、この dir をサービス用の user だけに絞る。
5. 別マシンから MCP の `initialize`・`tools/list` を呼び、`release` の葉 3 つだけが見える事。
6. 合成の app と CLI を `verify` で通し、`status` の `signing` が登録どおりの方式で `verified` になる事。署名済みの成果物を `codesign --verify --strict` で別に確かめる事。
7. 権限の無い操作（`publish`）が `forbidden` で止まる事。

## 6. 監査と復旧

- 台帳（`data/` の SQLite）と監査の記録が正本。サービスを止めても消えない。`launchctl kickstart -k system/<label>` で再起動しても、済んだジョブの状態は残る（実機で確かめた）。
- 失敗したジョブは `status` の `stage`・`error_code`・`blocker` を見る。原因を直した後、同じ要求を `submit` し直す。同じ（製品・版・mode・入力）は同じジョブとして扱われる。同じ版に別の入力は出せない（`version-input-conflict`）。
- 外す時は 2 つの label を `launchctl bootout` し、plist を消す。`data/` は残す（台帳と監査の記録を消さない）。
- **未検証**: OS の再起動からの復元と、console に誰も login していない状態での実行は、実機ではまだ確かめていない。
