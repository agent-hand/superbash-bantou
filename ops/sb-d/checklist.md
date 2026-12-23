# Issue #22 チェックリスト（SB-D）

終了条件 1〜4 を step ID に分解する。機械可読版は `checklist.json`（`evidence.mjs check` が読む）。この file は `build-checklist.mjs` が作る（直接編集しない）。

共通: 合格は実測（`exitCode` 0 か `verify` の pass）だけから導く。未実施・欠けは合格と書けない。`status` に書けるのは `fail` / `skip` だけ。

共通の禁止: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

## 終了条件 1: 棚卸し（切替前の現状を実測で残す）

### `1-args`（必須）現行の起動引数

- 証跡として残す値: launchd の ProgramArguments（値は伏せた形）、実 process の引数・PID、環境変数は名前だけ（値は残さない）
- 合否の判定規則: 実 process の引数が plist の ProgramArguments と一致する。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `1-lan-url`（必須）LAN の MCP URL

- 証跡として残す値: scheme・host・port・path（query と token は残さない）
- 合否の判定規則: host が loopback（127.0.0.1・localhost・::1）でなく LAN の宛先である。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `1-version`（必須）稼働中の版

- 証跡として残す値: npm package の版、integrity または sha256
- 合否の判定規則: 版と integrity が実測で取れている（推測・文書からの転記は不合格）。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `1-ledger`（必須）台帳

- 証跡として残す値: job の総数と状態別の件数、台帳 file の sha256、採取時刻
- 合否の判定規則: 件数と sha256 が取れている。切替後の 3-ledger-kept の比較元になる。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `1-rollback`（必須）rollback の準備

- 証跡として残す値: 旧版の固定版 tgz 名と integrity、旧 plist の退避先と sha256、戻し手順の読み合わせ記録
- 合否の判定規則: 退避物が現存し sha256 が一致し、戻し手順が文書にある。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

## 終了条件 2: 隔離検証（本番と分けた環境で、固定版の取得から復旧まで）

### `2-fresh-fetch`（必須）fresh npm cache で固定版を取得

- 証跡として残す値: 空の専用 cache dir（取得前の file 数 0）、固定版の指定（name@x.y.z）、取得 log の要約
- 合否の判定規則: 空の cache から registry 経由で固定版を取得できた（exitCode 0）。
- 禁止事項との関係: ローカル tgz の同版差替えや npx cache の直接編集で取得した場合は不合格。 この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `2-integrity`（必須）integrity / SHA 照合

- 証跡として残す値: registry の dist.integrity、取得物の sha512 または sha256、一致の有無
- 合否の判定規則: 取得物の hash が registry の値と一致。
- 記録の条件: outputs（sha256）必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `2-launchd-shape`（必須）launchd と同形の起動

- 証跡として残す値: ProgramArguments・user・WorkingDirectory・環境変数名が本番 plist と同形である比較結果、隔離であること（別 dataDir。port は別でもよい）
- 合否の判定規則: 本番と同形で起動し tools/list が返る。隔離環境の結果は 3 系列（本番切替）の合格に数えない。
- 禁止事項との関係: 別 port の隔離環境の成功を、本番切替の完了として書かない。 この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `2-worker-start`（必須）署名 worker の起動

- 証跡として残す値: 合成 fixture の job ID、worker の PID と起動時刻
- 合否の判定規則: job を 1 件処理し、worker が起動して成功した。
- 記録の条件: jobId 必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `2-idle-exit`（必須）idle 終了

- 証跡として残す値: idle 閾値、最後の job 時刻と worker 消滅時刻、PID が消えた事の実測
- 合否の判定規則: 閾値経過後に worker の PID が消えている（人手の kill でない）。
- 禁止事項との関係: 手動 kill・OS 再起動/logout で消した場合は不合格。 この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `2-old-job`（必須）旧 job の互換

- 証跡として残す値: 旧版で作った job ID、新版での status と prepare-download の結果、取得物の sha256 が旧と同一
- 合否の判定規則: 旧 job を新版で参照でき、sha256 が同一。
- 記録の条件: jobId 必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `2-recovery`（必須）復旧

- 証跡として残す値: 異常停止の方法（service 単位の操作に限る）、復旧までの時間、復旧後の job 処理の成功
- 合否の判定規則: 停止後に service と worker が復旧し、job が処理できる。
- 禁止事項との関係: OS 再起動・logout での復旧確認は不可（launchctl kickstart など service 単位だけ）。 この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

## 終了条件 3: 切替（本番の同じ URL のまま新版へ。失敗時は rollback）

### `3-precheck-zero`（必須）切替前の未完了 job と確立接続が 0

- 証跡として残す値: 未完了 job 数、確立接続数と採取方法
- 合否の判定規則: 未完了 job 0 かつ確立接続 0（実測）。0 でなければ切替に進まない。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `3-verify-state`（必須）切替後の状態照合

- 証跡として残す値: 取得版、起動引数（plist と実 process）、PID（切替前と違う事）、tools/list の内容（切替前と同じ名前の集合）
- 合否の判定規則: 4 項目すべてが期待値と一致。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `3-same-url`（必須）同じ URL のまま接続

- 証跡として残す値: URL の host・port・path が切替前と同一、client 側の設定を変えていない事
- 合否の判定規則: URL が不変で、別 Mac の既存設定のまま接続できる。
- 禁止事項との関係: 別 port・別 URL で通っても本番切替の完了としない。 この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `3-ledger-kept`（必須）台帳件数の保持

- 証跡として残す値: 切替前後の件数と台帳 sha256 の比較
- 合否の判定規則: 切替後の件数が切替前以上で、旧 job が全件参照できる。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `3-rollback-ready`（必須）失敗時に戻せる状態

- 証跡として残す値: 1-rollback の退避物が切替直前にも現存する確認
- 合否の判定規則: 退避物の sha256 が 1-rollback と一致。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `3-rollback-run`（任意）rollback の実行（失敗が起きた場合のみ）

- 証跡として残す値: 実行した事実・原因・戻し後の照合
- 合否の判定規則: 実行したなら記録する。記録がある場合、切替は不成立として扱い 3-verify-state を再度合格させる。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

## 終了条件 4: 別 Mac 実測（通常リモート開発 Mac から、既存 LAN の MCP URL だけで）

### `4-client`（必須）実測元が別の通常リモート開発 Mac

- 証跡として残す値: host 名（署名ホストと別）、OS と arch、使った道具の版（remote-sign.mjs の commit）
- 合否の判定規則: host が署名ホストと異なる。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-no-ssh-loopback`（必須）ssh 転送・loopback でない

- 証跡として残す値: MCP URL の host（LAN）、ssh の process・port forward が無い事、接続先が loopback でない事
- 合否の判定規則: URL の host が loopback でなく、ssh 経由でない。
- 禁止事項との関係: 署名ホストへ ssh・scp・port 転送した実測は不合格。 この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-cli-accept`（必須）未登録 CLI の受付

- 証跡として残す値: prepare-upload の結果（upload_id と期限。URL は残さない）、PUT の http 状態
- 合否の判定規則: Issue #22 の想定どおりの受付結果（実際の結果をそのまま記録。想定と違えば不合格）。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-cli-sign`（必須）未登録 CLI の署名

- 証跡として残す値: submit の job ID と最終 state、入力の sha256
- 合否の判定規則: state=succeeded で job ID がある。
- 記録の条件: jobId 必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-cli-fetch`（必須）未登録 CLI の取得

- 証跡として残す値: 成果物名・sha256・bytes、prepare-download と GET の照合結果
- 合否の判定規則: GET の sha256・bytes が status と一致（remote-sign.mjs の照合が「一致」）。
- 記録の条件: outputs（sha256）必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-cli-verify`（必須）未登録 CLI の検証

- 証跡として残す値: verify-artifact.sh の JSON
- 合否の判定規則: verify の overall が pass（sha256・codesign_verify・authority・runtime・leaf_sha256・archs が pass）。
- 記録の条件: verify 必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-cli-run`（必須）未登録 CLI の起動

- 証跡として残す値: 終了コードと先頭 1 行（sbd-hello <版> <nonce>）
- 合否の判定規則: 終了 0 で先頭行が埋め込んだ版と nonce と一致。
- 記録の条件: verify 必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-tui-sign`（必須）JAI TUI universal の署名

- 証跡として残す値: job ID、入力の sha256（製品名・版・file 名は内部記録だけ）
- 合否の判定規則: state=succeeded。
- 記録の条件: jobId 必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-tui-fetch`（必須）JAI TUI universal の取得

- 証跡として残す値: 成果物名・sha256・bytes
- 合否の判定規則: GET の sha256・bytes が status と一致。
- 記録の条件: outputs（sha256）必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-tui-verify`（必須）JAI TUI の sha / Authority / runtime / arch

- 証跡として残す値: verify-artifact.sh の JSON
- 合否の判定規則: Authority=bantou code signing、flags=0x10000(runtime)、TeamIdentifier=not set、leaf SHA-256=694940AF16579A477C3D96F3D3AC9CF91F32F085644D7735F2FF3D517D3B72FA、archs=x86_64+arm64、sha256 一致、すべて pass。
- 記録の条件: verify 必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-tui-run`（必須）JAI TUI の起動

- 証跡として残す値: --run の引数・終了コード・先頭 1 行（公開では合否だけ）
- 合否の判定規則: 終了 0。
- 記録の条件: verify 必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-existing-product`（任意）既存製品の署名・取得・検証（可能な場合）

- 証跡として残す値: 製品ごとの job ID と verify JSON
- 合否の判定規則: 実施したら、verify が pass であること。実施しない場合は欠けのまま（合格とは書けない）。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-idle-exit`（必須）idle 後の worker 終了の確認

- 証跡として残す値: idle 閾値と最後の job からの経過時間、worker 消滅の確認方法（MCP の応答か inventory の読み取り）
- 合否の判定規則: 閾値経過後に worker が居ない事が確認できた。
- 禁止事項との関係: ホストで人が操作して確かめたものは不合格（4-no-host-manual）。 この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-resign-after-idle`（必須）idle 後の再署名

- 証跡として残す値: 新しい nonce の fixture sha256（前回と違う事）、新 job ID、verify JSON
- 合否の判定規則: worker 終了後の新規要求が成功し、verify が pass。
- 記録の条件: jobId 必須、verify 必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-old-job-ref`（必須）旧 job の参照

- 証跡として残す値: 4-cli-sign の job ID、status と prepare-download の結果、取得物の sha256 が 4-cli-fetch と同一
- 合否の判定規則: idle 後も旧 job を参照でき sha256 が同一。
- 記録の条件: jobId 必須、outputs（sha256）必須
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-reject-other-job`（必須）別 job の拒否

- 証跡として残す値: 他の job ID（または別 principal の job）への操作と拒否の結果（error_code）
- 合否の判定規則: 拒否され、成果物が得られない。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-reject-bad-token`（必須）無効 token の拒否

- 証跡として残す値: 改変した受け渡し先への PUT/GET の http 状態（4xx）。token は残さない
- 合否の判定規則: 拒否され、成果物が得られない。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-no-publish`（必須）無断公開なし

- 証跡として残す値: 実行した release 系の操作の一覧（submit mode=verify だけである事）、公開先（Releases・tap・registry）が変わっていない確認
- 合否の判定規則: 公開系の操作が 1 件も無い。
- 禁止事項との関係: この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。

### `4-no-host-manual`（必須）ホスト側の人手操作なし

- 証跡として残す値: 署名ホストでの人手の操作が無かった旨と確認元（操作者の申告・ホストの操作記録）
- 合否の判定規則: 人手の操作（確認画面の承認・手動コマンド・再起動）が無い。
- 禁止事項との関係: 人手の介入があった実測は不合格。 この step を満たすために、ローカル tgz の同版差替え・npx cache の直接編集・OS 再起動/logout・別 port での本番完了扱いをしない。行ったら不合格（note に理由）。
