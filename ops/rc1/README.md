# ops/rc1: 署名 service の必要時起動への切替と rollback

署名 service を、常駐（KeepAlive）から launchd の socket activation による必要時起動へ切り替える・戻すための script。署名 host（macOS）の上で実行する。

## file

- `rc1-switch.sh`: `render` / `plan` / `apply` / `rollback` / `status`。
- `iso-old.sh`: `apply`・`rollback` を隔離で試すための、旧形式（常駐）の写しを立てる・片付ける（`up` / `snap` / `status` / `down`）。
- `rc1-env.zsh`: 上の 2 本が読む設定の読み込みと値の検査。単体では実行しない。
- `rc1.env.example`: 設定の雛形。値はどれも例。

## 設定

実環境の値（path・label・port・user・repo の URL）は `rc1.env` に書く。`rc1.env` は repo に入れない（`.gitignore` 済み）。秘密（鍵・証明書・token）は `rc1.env` にも書かない。

```sh
cp rc1.env.example rc1.env && chmod 600 rc1.env   # 値を入れる
```

別の場所の file を使う時は環境変数 `RC1_ENV` で指す。持ち主が自分か root で、他人が書けない file だけ読む。

## 手順

1. `rc1-switch.sh plan --commit <40 桁> --idle <秒> [--snapshot <控えの dir>]`: 読み取りだけ。新しい plist の案と差分を stage に作る。
2. 隔離での確認: `iso-old.sh up` → `iso-old.sh snap` → `RC1_ISO=1 rc1-switch.sh apply ...` → `RC1_ISO=1 rc1-switch.sh rollback` → `iso-old.sh down`。
3. 本番: `rc1-switch.sh apply --commit <40 桁> --idle <秒> --snapshot <控えの dir> --tgz <固定版の tgz> --tar-sha256 <64 桁> --content-sha256 <64 桁>`。
4. 戻す: `rc1-switch.sh rollback`。

`plan` / `status` / `render` は対象を変えない。`apply` / `rollback` は対象の job を止めて起動し直すので、本番では承認を得てから実行する。

## 変える物・変えない物

- 変える物: `etc/config.json`（`activation` を足すだけ）、service の plist、入口の plist（toolset の指定だけ）、`run/` の ACL（足りない行だけ）。
- 足す物: `<root>/rc1/`（展開した package、起動元 `release-activate`、node の写し）。
- 変えない物: 既存の `pkg/`、台帳、鍵、TLS、受け渡し口の設定、入口の URL と port。
- 控え: `etc/*.pre-rc1`。`rollback` はそこから写して戻す。

## 確認の状態

- この dir の版は、手元での構文確認・`render`・設定の拒否の確認と、実機での `plan`（読み取りだけ）まで。
- 隔離での `apply`・`rollback` と実物の署名は、実環境値を script に直接書いていた元の版で確認した。この dir の版（設定の読み込みを差し替えた版）では未実行。
- 本番での `apply`・`rollback` は未実行。
