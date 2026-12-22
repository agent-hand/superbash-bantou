# リリースサービスの責務と MCP 契約

状態: 契約（R1）。実装は R2（受付）・R3（ジョブ台帳）・R4（署名）で足す。この文書と `.manifest/toolconfig.json` の `release` が正本で、食い違えば test が落ちる。

## 1. 目的と責務の分担

作業セッションが別の Mac の人やエージェントへ頼み直さずに、MCP から認可済みのリリースを始め、署名・配布・検証の結果まで追えるようにする。Git も GitHub も必須にしない。

| 層 | 持つ物 | 持たない物 |
|---|---|---|
| superbash 本体 | manifest の公開と `superbash-command` の実行 | 製品・署名・状態 DB・専用の MCP method |
| この toolset の `release`（葉 4 つ） | 引数の検査と、常駐サービスへの受付・照会 | 鍵・公開の資格・製品ごとの分岐・build や署名の実行 |
| 常駐サービス（この repo で保守） | 受付の保管、ジョブ台帳、署名・検証・公開の実行、監査の記録 | 製品の build・版・更新の規約 |
| 署名用 Mac の管理設定（repo の外） | 製品の登録（成果物の種類・署名方式・配布先・主体の権限） | — |
| 各製品の repo | build・版・Cask・更新の規約 | 署名鍵・公開の資格 |

共通の code に製品名での分岐を書かない。製品の違いは管理設定の登録値だけで表す。

## 2. 入口と公開範囲

- 新しい作業セッション向けの入口は、superbash を別の起動設定で立て、`--allow-cmd release` で `release` の葉だけを出す。`macbuild`・`npm`・`github`・`gitea` はこの入口に出さない。
- 既存の入口（0.6.x の利用者）は今の起動設定のまま動く。既存の command・引数・終了 code は変えない（7 章）。
- 入口の認証は既存の認可済みの運用層で終端する。既定では外部へ公開しない。
- **主体の決め方**: 葉は、入口の起動設定が指す Unix socket で常駐サービスへつなぐ。サービスは socket ごとに登録された主体として扱う。主体を MCP の引数では受け取らない。socket の path は起動設定の環境変数 `RELEASE_SERVICE_SOCKET`（絶対 path）で渡し、葉は 1 行の JSON で要求し 1 行の JSON で応答を受ける（`{"v": 1, "op": "<葉の名前>", "args": {...}}`。`args` の名前は snake_case）。
- 主体の登録が無い socket からの要求は、`submit` の `mode=publish` を必ず拒否する（`principal-unknown`）。
- 入口の process は、署名の keychain と公開の資格を読めない OS のユーザーで動かす。サービスだけがそれらを読む。配置と最小権限の手順は `release-service-ops.md`。

## 3. 葉の契約

出力は stdout に JSON を 1 つ。出力の名前は snake_case、引数の名前は toolset の作法どおり camelCase（`uploadId`・`jobId`）。資格情報・鍵・keychain の path・非公開の配布先の URL は、どの葉も返さない。

### 3.1 `release prepare-upload`

Git なしの入力の受け渡し口を 1 つ発行する。

入力:

| 引数 | 必須 | 値 |
|---|---|---|
| `project` | ○ | 製品の ID（例 `bantou-desktop`・`jai-tui`・`binone`）。登録済みならその登録、未登録なら入口の主体の固定の署名ポリシー（5.1）で受ける |
| `version` | ○ | 製品の版。`[0-9A-Za-z.+-]` だけ、先頭は英数字 |
| `kind` | ○ | `app-archive`・`cli-archive`・`source-archive` |
| `bytes` | ○ | 送る file の大きさ（正の整数） |
| `sha256` | ○ | 送る file の SHA-256（hex 64 文字、小文字） |

```json
{"name": "release prepare-upload", "args": {"project": "binone", "version": "1.4.0", "kind": "app-archive", "bytes": 48211034, "sha256": "<hex64>"}}
```

```json
{"ok": true, "upload_id": "upl_01JF3Z8K2M", "expires_at": "2026-12-22T03:10:00Z", "upload": {"method": "PUT", "url": "https://<upload-host>/u/<one-time-token>", "headers": {"Content-Type": "application/octet-stream"}}}
```

- `upload.url` は期限つき・1 回だけ書ける。読み出しには使えない。会話や Issue に転載しない。
- サービスが受け渡し口の TLS を終端する設定では、`upload` に `tls`（`cert_pem`＝受け渡し口の証明書の PEM、`cert_sha256`＝その DER の SHA-256、hex 64 文字）が載る。呼び出し元は、接続先の証明書がこの 1 枚と同じ時だけ送る（SAN や公開 CA には頼らない）。`cert_pem` と `cert_sha256` が合わない応答では送らない。鍵は載らない。`tls` が無い時は、通常の CA の検証で送る。
- 受け渡し先が HTTPS で登録されていなければ発行しない（`upload-endpoint-unavailable`）。
- 送信は作業セッションの側が HTTP で行う。MCP の引数や出力に file の中身を載せない。
- サービスは受信した物の大きさと SHA-256 を計算し直し、宣言と違えば捨てる。合えば `upload_id` を発行した主体・製品・版・種類・hash に束ねて読み取り専用にする。

### 3.2 `release submit`

ジョブを受け付ける。受付だけをして、すぐ返る。

| 引数 | 必須 | 値 |
|---|---|---|
| `project` | ○ | 製品の ID（`prepare-upload` と同じ） |
| `version` | ○ | 製品の版 |
| `mode` | ○ | `verify`（署名と検証まで。端末の外へ出さない）・`publish`（登録済みの配布先へ出す） |
| `uploadId` | どちらか 1 つ | 確定済みの受付の ID |
| `commit` | どちらか 1 つ | 登録済みの Git の完全な commit ID（hex 40 文字）。repo と許す ref は管理設定の側。現状のサービスは repo の登録を持たず、`commit` の入力を全件 `commit-not-allowed` で拒否する。いま使える入力は `uploadId` だけ |

```json
{"name": "release submit", "args": {"project": "binone", "version": "1.4.0", "mode": "verify", "uploadId": "upl_01JF3Z8K2M"}}
```

```json
{"ok": true, "job_id": "job_01JF3ZB7QH", "state": "queued", "deduplicated": false}
```

- 同じ（製品・版・mode・入力）の再呼び出しは、新しいジョブを作らず同じ `job_id` を返す（`deduplicated: true`）。失敗したジョブなら、済んでいない工程だけを続ける。
- 同じ製品・版で入力の hash が違う物は拒否する（`version-input-conflict`）。
- `publish` は、同じ入力の hash の `verify` が合格済みで、主体に公開の権限がある時だけ受け付ける。
- 署名方式・entitlements・配布先・channel は引数に無い。製品の登録値だけで決まる。

### 3.3 `release status`

| 引数 | 必須 | 値 |
|---|---|---|
| `jobId` | ○ | `submit` が返した ID |

```json
{"name": "release status", "args": {"jobId": "job_01JF3ZB7QH"}}
```

```json
{
  "ok": true, "job_id": "job_01JF3ZB7QH", "project": "binone", "version": "1.4.0", "mode": "publish",
  "state": "failed", "stage": "publishing", "error_code": "cask-update-failed", "error": "<伏せ字済みの 1 行>",
  "blocker": {"stage": "publishing", "step": "cask", "resumable": true},
  "input": {"kind": "app-archive", "sha256": "<hex64>", "bytes": 48211034},
  "signing": {"method": "adhoc", "verified": true},
  "artifacts": [{"name": "Binone-1.4.0-arm64.dmg", "sha256": "<hex64>", "bytes": 51820311}],
  "distribution": {"channel": "verification", "visibility": "public", "reconciled": {"release": "present", "assets": "match", "cask": "missing"}, "urls": []},
  "timestamps": {"queued_at": "2026-12-22T02:41:10Z", "updated_at": "2026-12-22T02:49:55Z"}
}
```

- `distribution.urls` は、製品の登録で「返してよい」とした URL だけ。非公開の製品では空で、`distribution.ref` に伏せた参照 ID だけを返す。
- `signing.method` は `adhoc`・`self-signed`・`developer-id` のどれか。登録された方式と実際の署名が違えば失敗にし、別の方式へは落とさない。
- `artifacts` の形（zip か dmg）と名前は、製品の登録（`output`）で決まり、要求からは受けない。省けば `<製品>-<版>-signed.zip`。dmg は作った後に検査し、mount した中身の署名を照合してから成果物にする。
- ほかの主体のジョブは見えない（`job-not-found` と同じ応答）。

### 3.4 `release prepare-download`

署名済み成果物の取得口を 1 つ発行する。完了（`succeeded`）した自分のジョブの、`release status` の `artifacts` にある物だけ。

| 引数 | 必須 | 意味 |
| --- | --- | --- |
| `jobId` | ○ | `release submit` が返した `job_id` |
| `name` |  | `artifacts` にある成果物の名前。成果物が 1 つの時は省ける |

```json
{"name": "release prepare-download", "args": {"jobId": "job_01JF3ZB7QH", "name": "Binone-1.4.0-arm64.dmg"}}
```

```json
{"ok": true, "download_id": "dl_01JF3ZD4TN", "expires_at": "2026-12-22T03:40:00Z", "artifact": {"name": "Binone-1.4.0-arm64.dmg", "sha256": "<hex64>", "bytes": 51820311}, "download": {"method": "GET", "url": "https://<upload-host>/d/<one-time-token>"}}
```

- `download.url` は期限つき・1 回だけ読める。会話や Issue に転載しない。
- `download` にも、`upload` と同じ条件・同じ形の `tls` が載る。取得の時も、接続先の証明書がその 1 枚と同じ時だけ読む。
- 取得した file の大きさと SHA-256 を、返った `artifact` の `bytes`・`sha256` と照合する。合わない物は使わない。
- 転送が途中で切れた時・期限が切れた時は、呼び直して新しい url を得る。発行し直すと、同じ成果物の古い未使用の url は使えなくなる。
- 返す場所は台帳の名前から決まる。要求の path は使わない。ほかの主体のジョブの成果物は取得できない（`job-not-found`）。

### 3.5 終了 code

| code | 意味 |
|---|---|
| 0 | 受付・照会が通った（`status` はジョブが `failed` でも 0。状態は JSON で読む） |
| 1 | サービスが要求を拒否した（`error_code` つき） |
| 2 | 使い方の誤り（引数の形・組み合わせ） |
| 4 | 常駐サービスに届かない、入口の設定の誤り |

失敗の JSON は `{"ok": false, "error_code": "...", "error": "..."}`。

## 4. 状態の遷移

```
queued → validating → building → signing → verifying ─┬→ succeeded            （mode=verify）
                                                      └→ publishing → published → succeeded   （mode=publish）
どの状態からも → failed（stage と blocker を残す）
failed ─（同じ submit の再呼び出し、または サービスの再起動）→ blocker.stage から再開
```

| state | 意味 |
|---|---|
| `queued` | 受け付けた。署名機の上のジョブは直列で、順番を待っている |
| `validating` | 入力の束縛（主体・製品・版・種類・hash）と展開の検査 |
| `building` | 署名鍵と公開の資格を持たない別の権限での build・梱包（成果物の受付では通過するだけ） |
| `signing` | 登録された方式での署名 |
| `verifying` | 署名・アーキテクチャ・期待する identity・更新用の資産の検証 |
| `publishing` | 配布先の照合と、済んでいない工程だけの実行 |
| `published` | 配布先に成果物がある。Cask の反映と取り直しての照合はまだ |
| `succeeded` | `verify`: 検証まで合格。`publish`: Cask の反映と、公開物の取り直し・hash の照合まで合格 |
| `failed` | 止まった。`stage`・`error_code`・`blocker` を見る |

- 署名が通っても Cask の反映が済むまでは `succeeded` にしない。
- `publishing` の途中で落ちたら、まず配布先を照合する。同じ tag・同じ版を上書きしない。あった物の hash が違えば `distribution-conflict` で止める。
- `verify` は端末の外へ何も出さない。

## 5. 権限

主体ごと・製品ごとに、管理設定で次の権限を登録する。

| 操作 | 要る権限 | 補足 |
|---|---|---|
| `prepare-upload` と送信 | `upload` | 書けるのは発行された 1 回だけ |
| `submit` `mode=verify` | `verify` | 入力は自分が確定させた `upload_id` か、登録済みの commit |
| `submit` `mode=publish` | `publish` | `upload` とは別の権限。同じ hash の `verify` の合格が前提 |
| `status` | 自分のジョブ | ほかの主体のジョブは見えない |

MCP から入れられない物:

| 入れられない物 | 代わりに決まる場所 |
|---|---|
| shell・任意の command・build の script | 無い（署名の担当は build の script を走らせない） |
| 任意の URL・任意の path | 受付の ID と登録済みの commit だけ |
| entitlements・署名の identity・署名方式 | 製品の登録 |
| 配布先・channel・Cask の場所 | 製品の登録 |
| 環境変数・資格情報・主体の名前 | 入口の起動設定とサービスの管理設定 |

### 5.1 未登録の製品と、認証の無い入口

- 管理設定の `policies.<主体>` に、未登録の製品に使う固定の署名ポリシー（`kinds`・`maxBytes`・`arch`・`signing`・`output`）を書ける。`projects` に無い製品 ID の要求は、その入口の主体にポリシーがある時だけ、そのポリシーで受ける。無ければ `project-unknown`。
- 署名の方式と identity はポリシーだけで決まり、要求の引数では変えられない。権限は `upload` と `verify` だけで、`publish` は受けない（`grants`・`distribution`・`output.updater` はポリシーに書けない）。署名済みの物は `release prepare-download` で呼び出し元へ返し、配布は呼び出し元が行う。
- 認証の無い入口（既存の LAN の入口など）に `release` を出した場合、その入口から届く者は全員が同じ 1 つの主体になる。サービスは利用者ごとの本人確認をしていない。個別のジョブと成果物の境界は、推測できない `job_id`・`upload_id` と、ジョブごとの期限つき・1 回限りの upload / download の token だけで持つ。無い ID・ほかのジョブの token・使用済みや期限切れの token は拒否する。
- そのため、認証の無い入口は既存のネットワークの範囲の中だけに置き、外部へ公開しない。
- 管理設定の `readAs.<主体>` に、その主体が参照できるほかの主体の名前の列を書ける（入口の socket を替えて主体の名前が変わった時に、前の主体のジョブの履歴を引き継ぐための物）。効くのは `status`・`prepare-download`・同じ入力の出し直しの照合だけで、権限（`grants`）は増えない。向きは片方だけで、書かれた側の主体からは読めない。書かなければ、ほかの主体のジョブは見えない。

## 6. `error_code`

| error_code | 葉 | 意味 |
|---|---|---|
| `service-unavailable` | 全部 | 常駐サービスに届かない（終了 4） |
| `principal-unknown` | 全部 | 入口の主体が登録されていない |
| `invalid-request` | 全部 | 要求の形が不正（葉の検査を通らない形がサービスへ届いた） |
| `forbidden` | 全部 | その製品・操作の権限が無い |
| `project-unknown` | prepare-upload・submit | 登録されていない製品 |
| `kind-not-allowed` | prepare-upload・submit | その製品に登録されていない種類 |
| `upload-endpoint-unavailable` | prepare-upload | HTTPS の受け渡し先が登録されていない |
| `upload-too-large` | prepare-upload | 製品の上限を超える |
| `job-not-succeeded` | prepare-download | 完了（succeeded）していないジョブ |
| `artifact-not-found` | prepare-download | そのジョブに無い成果物。成果物が 1 つでない時に `name` を省いた |
| `upload-not-found` | submit | 無い・期限切れ・ほかの主体の `upload_id` |
| `upload-incomplete` | submit | まだ確定していない |
| `upload-mismatch` | submit | 製品・版・種類が受付と違う |
| `commit-not-allowed` | submit | 登録済みの repo・許した ref に無い commit（現状は `commit` の入力の全件） |
| `version-input-conflict` | submit | 同じ版で入力の hash が違う |
| `verify-required` | submit | 同じ hash の `verify` の合格が無い |
| `job-not-found` | status | 無い、またはほかの主体のジョブ |
| `archive-invalid` | status | 展開の検査で拒否（絶対 path・脱出・重複・特殊 file・上限超過） |
| `build-failed` | status | build・梱包が失敗 |
| `signing-key-unavailable` | status | 登録された方式の鍵が無い。ほかの方式へは落とさない |
| `signing-failed` | status | 署名が失敗 |
| `signature-mismatch` | status | 期待する identity・方式・runtime flags と違う |
| `arch-mismatch` | status | 期待するアーキテクチャと違う |
| `update-asset-invalid` | status | 更新用の資産の署名・版・hash が合わない |
| `publish-credential-unavailable` | status | 配布先の権限が無い。迂回しない |
| `distribution-conflict` | status | 配布先に同じ版の別の物がある |
| `publish-failed` | status | 配布先への配置が失敗 |
| `cask-update-failed` | status | Cask の反映が失敗 |
| `fetch-verify-failed` | status | 公開物を取り直した hash が合わない |
| `interrupted` | status | サービスの停止で中断。再開できる |

`error` は伏せ字済みの 1 行で、機械は `error_code` だけを読む。

## 7. 互換の方針

- package の名前（`superbash-bantou`）は変えない。
- 0.6.x の command（`macbuild info`・`macbuild tauri`・`macbuild sign`・`npm publish`・`github repo create`・`github release create`・`gitea repo create`・`gitea release create`）の名前・引数・出力・終了 code は変えない。
- `release` は足すだけの上の要素で、tool も別（`release`）。既存の起動設定で `--allow-cmd` に名前を並べている入口には出ない。`--allow-cmd` 無しの入口には葉が見えるが、サービスが無ければ終了 4 で何もしない。
- `error_code` と `state` は足す事はあっても、意味を変えない・消さない。知らない値は失敗として扱える形にする。
- 旧い経路（Bantou 専用の手順、`macbuild upload`・`macbuild release`）は、新しい経路で 3 製品を実機で確かめるまで残す。

## 8. この文書の範囲の外

稼働機への適用、安定版の Cask の切り替え、Developer ID への移行、公証の義務化。署名・配布・稼働機への適用は別の操作のままにする。
