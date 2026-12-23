# 必要時起動の署名: 基点・配備の差分と既存資産の記録（SB-A / agent-hand/superbash#21 タスク 1）

記録日: 2026-12-23。「確認」は SB-A が repo・registry・CI を読んで確かめた事、「記録」は Issue・引継ぎ文書に書かれている事（実機は見ていない）。mac200 の実機の棚卸しは SB-D（#22 タスク 1）が行う。

## 1. ref と版

| ref | commit | `package.json` の version |
|---|---|---|
| `origin/main` | `f1445ef4554c12bd92ccad36e230d37d7274fb9e` | 0.9.0 |
| 基点 `origin/r10-remote-signing` | `b5704cb0f8e33881e50ab59e9509188735947354` | 0.9.0 |
| `origin/r20-signing-keychain` | `3c1b59c78bede24828c512885be1cc76ed275367` | 0.9.0 |

- 確認: main だけにある commit は 1 つ（`f1445ef`、#27）。その tree は r20 の tree と同一で、r20 は基点の祖先。つまり main の中身は基点に全部入っている。
- 確認: 基点だけにある commit は 32。main → 基点の差は 39 file、+2574 / -220（`ops/r10` の追加 14 file、`service/src` 5、`tools/release/src` 5、`tests` 4、`docs` 3、`.manifest` 1、dist 7）。
- 確認: 版は 3 つとも 0.9.0。同じ版名で中身が複数ある。次の版で必ず上げる（契約 6 章）。

## 2. 公開版と配布経路

- 確認: npm の registry に `superbash-bantou` は無い（`npm view` が E404。非公開で見えないだけかは区別できていない）。`agent-hand/superbash-bantou` の tag・release は 0 件。`0.10.0-rc.1` は未使用。
- 未確認: GitHub Packages の有無（権限が足りず読めなかった）。
- 確認: superbash 本体は npm に公開済み（latest `0.4.2`）。toolset の取得は `npm pack <指定>`。README が示す指定は `github:agent-hand/superbash-bantou`（既定の branch）か「名前@版」。
- 確認: `npm pack github:agent-hand/superbash-bantou#<commit の完全な ID>` を fresh な cache で 2 回実行し、同じ物になった（commit `edce6fb` で 85 file、tarball の sha256 と sha512 が 2 回とも一致、中の `service/dist/release-service.mjs`・`tools/release/dist/cli.mjs` は commit の物と一致）。
- 記録: mac200 の今の配備は、手元の tgz を `file:<絶対 path>` で渡す形で、版名 0.9.0 のまま中身を差し替えた物。これは正式配備としない（#10）。
- 未決: 正規の配布経路（tag 指定の `github:` か、npm の registry か）と、プレリリース作成の承認。#21 で Sam へ確認中。

## 3. package・dist・test

- 確認: `files` は `.manifest/`・`tools/`・`service/dist/`・`service/keychain/`。`ops/`・`docs/`・`tests/` は tarball に入らない。build の出力は `tools/{macbuild,publish,release}/dist/{cli,main}.mjs` と `service/dist/release-service.mjs`。
- 確認: 基点の `tools/*/dist` 6 file は、CI の手順（`npm ci` → `npm run build`）で再現しなかった。差は bundle の中のコメントの path だけ（worktree の外の `node_modules` で作られていた）。`service/dist` は再現した。基点の CI は linux の `git diff --exit-code` で失敗している（macos は cancelled）。
- 対応: `4d69b2e` で 6 file を作り直した（コメント行以外の差が 0 行である事を確かめた上で commit）。手元では作り直しても差分なし。CI の結果は引継ぎ文書を見る。
- 確認: `4d69b2e` の `node --test` は tests 179・pass 178・fail 0・skipped 1（手元の mac、node v24.16.0。CI は node 22）。

## 4. 起動設定と mac200 の既存配備（記録。実機は未確認）

- repo に plist の本体は無い。`ops/r10` の script が生成する。launchd の `Sockets`（socket activation）を使う plist は無い。
- `docs/release-service-ops.md` の今の定義は、service と入口の 2 つとも LaunchDaemon で `RunAtLoad` と `KeepAlive` を付ける（常時起動）。必要時起動では service の側からこの 2 つを外す（契約 2 章）。この文書の書き換えは、SB-B の実証の後に SB-A が行う。
- 記録: mac200 の本番は入口が port 7391、受け渡し口が 8443。入口は署名専用の socket（`sign.sock`、mode 600）へつなぐ。rollback 用の控え（`pre-r10s`）と `~/r10-sock-stage` が残っている。台帳に試験の job が 1 件残っている。

## 5. 未完了・未検証（引き継いだ物）

- 本番 7391 での rollback の実行、製品そのものの 7391 経由の署名、実際の Claude session の張り直し（#10 の記録）。
- Mac の再起動の後の再署名、console に誰も login していない状態での署名（`docs/release-service-ops.md` 4 章）。
- 本番の実 plist の中身、service の実行 user 名、本番の tgz の中身と基点の照合（SB-D の棚卸しで確かめる）。

## 6. 担当の境界の補足

契約（`docs/on-demand-signing.md` 7 章）のとおり。Issue に明記の無かった 2 点は次のとおりにする。

- `docs/` は SB-A。SB-D の実機の手順は `ops/` の下に置き、`docs/` へ入れる時は SB-A へ依頼する。
- `tests/` は、自分の書いてよい source に対応する test をその担当が書く。package の構成を固定する `tests/spec.test.js` と、版・manifest に関わる test は SB-A。
