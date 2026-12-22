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
- 未登録の製品を受ける主体には、`policies.<主体>` に固定の署名ポリシー（`kinds`・`maxBytes`・`arch`・`signing`・`output`）を書く。`grants`・`distribution`・`output.updater` は書けない（書くと設定の読み込みで止まる）。権限は `upload`・`verify` だけになる。契約は `release-service.md` の 5.1。
- 署名方式は登録値だけで決まる。登録された方式の鍵が無ければ `signing-key-unavailable` で止まり、ほかの方式へは落ちない。
- 製品の違いは、この登録値だけで表す。共通の code には製品の名前を書かない。

## 4. 署名の keychain

- `adhoc` は鍵を使わない。keychain の用意は要らない。
- `self-signed` と Developer ID は、サービス用の user から、GUI の対話なしで identity を使える状態にしておく必要がある。identity は keychain の中だけに置き、設定・引数・出力・log には名前以外を書かない。Tauri の updater の鍵は Apple の code 署名の鍵とは別物で、同じ keychain・同じ設定の項目に混ぜない。
- 鍵を使う方式は、サービス専用の file 型 keychain を使う（login keychain・System keychain は使わない。GUI の login にも依らない）。
  - 置き場: `<root>/etc/signing/`（サービス用の user だけ、0700）。中は `release.keychain-db`（0600）、`keychain.secret`（解錠用の乱数、0600）、`home/`（サービスが署名の時に使う HOME。検索先はこの keychain 1 件だけ）、`setup-home/`。
  - 作り方: `sudo <libexec>/release-keychain-setup <identity.p12 の絶対 path>` を、署名用 Mac の端末で 1 回実行する。root でするのは p12 を開く事とサービス用の user へ権限を落とす事だけ。p12 の password は端末から echo なしで読む。keychain の password は乱数で作り、`security -i` の標準入力でだけ渡す（引数・環境変数・log に載せない）。import は `-T /usr/bin/codesign`（`-A` は使わない）、続けて `set-keychain-settings -t 600`（解錠から 600 秒で自動で施錠する。ジョブが施錠の前に落ちても開いたままにしない）と `set-key-partition-list -S apple-tool:,apple:,codesign:` を、この keychain にだけ掛ける。
  - 期待する identity は、隣の `release-keychain-setup.json`（root の持ち物）の `certSha1`・`certSha256` で決める。keychain が既にあれば検査だけをし（引数なしの `sudo release-keychain-setup` でも同じ）、指紋が違えば何も変えずに拒否する。失敗した時は作りかけの keychain と secret を消す。p12 の写しは成否に関わらず消す。
  - サービスの設定: `config.json` の `signing`（`keychain`・`secretFile`・`helper`・`home`）と、製品ごとの `signing.certSha1`・`signing.certSha256`。入口・MCP の引数からは受けない。
  - 署名ジョブの流れ: helper（`release-keychain unlock`）で解錠 → 明示した keychain から SHA-1 の一致する identity が 1 件である事を確かめる → `codesign --keychain <path>` → 署名した物の leaf 証明書を SHA-256 で照合 → 終わりに必ず施錠する。施錠に失敗した時は、署名が失敗していても捨てずに、元の error に施錠の失敗を足して残す。
  - 自己署名の証明書に信頼設定は足していない（合成の自己署名の証明書は、信頼設定なしで署名・検証とも通った）。
- 更新用の鍵（Tauri updater）は `<root>/etc/updater/`（サービス用の user だけ、0700・鍵は 0600）に置き、製品の `output.updater.keyFile` で指す。code 署名の keychain には入れない。
- identity の差し替え（証明書の更新・別の identity への切替）: 途中のジョブが無い事を確かめ、`etc/signing/` を別名へ移して控えにし、`release-keychain-setup.json` の指紋を書き換えてから、setup をもう一度実行する。戻す時は、新しい `etc/signing/` を消して控えと元の json を戻す。差し替えの間、鍵を使う署名ジョブは `signing-key-unavailable` で止まる（`adhoc` の製品には影響しない）。
- 実機で通した範囲（署名用 Mac、macOS 15.7、FileVault は off）: 合成の自己署名の証明書で、keychain の作成 → 限定 import → 解錠 → app・CLI・2 つの app の dmg と更新アセットの署名 → 施錠 → `launchctl kickstart -k` でのサービス再起動 → 再署名。
- 実物の identity で通した範囲（2026-12-22、同じ署名用 Mac）:
  - setup は本人が 1 回だけ実行した。別の Mac の端末から `ssh -t <p12 の持ち主>@<署名用 Mac> sudo <libexec>/release-keychain-setup <identity.p12 の絶対 path>`。入力は 2 つで、順に sudo の login password、p12 の password。setup は p12 の持ち主を `SUDO_UID` で検査するので、p12 の持ち主とは別の user で ssh して sudo すると拒否される。画面共有越しの入力は届かない事があったので、端末（ssh -t）で行う。setup の成功の後、p12 は消えている。
  - 以後は追加の認証なしで、別の Mac から MCP で upload → verify → status が通った。自己署名の identity の 2 製品（複数 app の dmg と Tauri updater の更新アセット、universal の CLI の tar.gz）で、`launchctl kickstart -k` でのサービス再起動の前後とも succeeded、終わりに keychain は施錠。
  - 署名した物の確認: `codesign --verify --strict` が 0、hardened runtime、identifier、architecture、leaf 証明書が旧版の署名者と同じ事。
  - 検証チャネルへの publish → Cask の取得と導入 → 起動 → 旧版からの `brew upgrade` を 2 製品で通した。Tauri updater の署名と `latest.json` は、製品の設定にある公開鍵で検証した。非公開の製品は非公開の repo と tap のままにした。
  - `adhoc` の製品は、keychain の切替の後も verify が通る（鍵を使わないので影響を受けない）。
- 復旧: サービスだけの再起動（`launchctl kickstart -k system/<label>`）の後は、何もしなくても署名できる（解錠用の乱数は file にあり、ジョブごとに解錠して施錠する）。setup をやり直す必要は無い。引数なしの `sudo release-keychain-setup` は検査だけをする。
- **未検証**: Mac 本体の再起動の後の再署名、console に誰も login していない状態での署名（どちらも、稼働中の署名用 Mac を止めずには試せなかった。試した時は console に user が login していた）。サービスは system domain の LaunchDaemon で、検索先は専用の keychain 1 件だけなので GUI の login には依らない作りだが、実測するまで成功扱いにしない。

## 5. 配置の後の点検

1. `launchctl print system/<label>` で、2 つとも `state = running`、`username` が意図した user である事。
2. 入口の port と受け渡し口の port が loopback で待ち受けている事。
3. 入口用の user から、`etc/config.json`・TLS の鍵・`data/` が読めない事。
4. 入口用の user から、サービス用の user の `~/Library/Keychains` の中の file が読めない事。実機検証の Mac では、dir の一覧だけは group の権限で出来た（中に keychain の file は無く、書き込みは出来なかった）。鍵を置く前に、この dir をサービス用の user だけに絞る。
5. 別マシンから MCP の `initialize`・`tools/list` を呼び、`release` の葉 4 つだけが見える事。
6. 合成の app と CLI を `verify` で通し、`status` の `signing` が登録どおりの方式で `verified` になる事。署名済みの成果物を `codesign --verify --strict` で別に確かめる事。
7. 権限の無い操作（`publish`）が `forbidden` で止まる事。

## 6. 監査と復旧

- 台帳（`data/` の SQLite）と監査の記録が正本。サービスを止めても消えない。`launchctl kickstart -k system/<label>` で再起動しても、済んだジョブの状態は残る（実機で確かめた）。
- 失敗したジョブは `status` の `stage`・`error_code`・`blocker` を見る。原因を直した後、同じ要求を `submit` し直す。同じ（製品・版・mode・入力）は同じジョブとして扱われる。同じ版に別の入力は出せない（`version-input-conflict`）。
- 外す時は 2 つの label を `launchctl bootout` し、plist を消す。`data/` は残す（台帳と監査の記録を消さない）。
- **未検証**: OS の再起動からの復元と、console に誰も login していない状態での実行は、実機ではまだ確かめていない。

## 7. 別マシンから事前登録なしで受ける配置（agent-hand/superbash#10。未適用・実機は未検証）

2 節の「入口も受け渡し口も loopback、別マシンは ssh の port 転送」は R4 の実機検証の記録で、そのまま残す。この節は、既存の MCP 接続だけで（ssh の転送なしに）受付 → PUT → submit → status → prepare-download → GET を通すための配置の案を書く。手元の偽の署名実行系では通したが、署名用 Mac への適用・別端末からの実接続・実物の署名はまだ行っていない。

- 変える物は 4 つ。(1) service と toolset を候補版へ差し替える。(2) 管理設定に別マシン用の socket（主体を 1 つ、mode 600）と `policies.<主体>` を足す。(3) 受け渡し口を署名用 Mac の LAN の住所 1 つで待ち受け、`upload.publicBase` を同じ住所の https にする（`0.0.0.0` では待ち受けない）。(4) 既存の MCP 入口から `release` の葉を出し、入口の user がその socket へ届くようにする。
- (1)〜(3) は `ops/r10/r10-lan.sh`（`apply <tgz の sha256>`・`rollback`・`status`・`selftest`）と `ops/r10/r10-config.cjs` で行う。控えは `pkg/package.pre-r10`・`pkg/<tgz>.pre-r10`・`etc/config.json.pre-r10`。`rollback` は控えを消費せず、起動を確かめた後にだけ控えを別名へ退ける。(4) は script に入っていない。
- 呼び出し元は `ops/r10/remote-sign.mjs`。受け渡し先の host が MCP の接続先と同じ時だけ送り、取得は一時名へ書いて SHA-256 と大きさが一致した後にだけ正の名前へ置く。同名の file が既にあれば消さずに失敗で終える。
- 未完了の job: service は停止の合図で走っている工程を `interrupted` として残し、次の起動で止まった工程から続ける（差し替え前の版も同じ。code を読んで確かめた。差し替えを挟んだ実走は未検証）。ただし、未登録の製品の job が未完了のまま旧版へ戻すと、旧版には `policies` が無いので回復の時に `project-unknown` で止まる。`apply` と手動の `rollback` は、未完了の job が 0 件の時だけ進む。
- **未決（決まるまで適用しない）**: 受け渡し口の証明書は自己署名で、SAN は loopback だけ。別マシンが追加設定なしで検証する方法は、MCP の応答に証明書を載せて呼び出し元がその 1 枚に固定する形を実装した（手元の偽の署名実行系で通した。署名用 Mac・別端末では未検証。採否は agent-hand/superbash#10 の Q1 の回答待ち）。どの既存入口へ葉を足すか、認証の無い LAN の入口の主体へ実物の identity の利用を許すかも未決。認証の無い入口へ署名の機能を開ける事はしない。
