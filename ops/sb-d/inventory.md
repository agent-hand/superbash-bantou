# SB-D 1.1 現実機 npx/launchd 構成・版・rollback の棚卸し（mac200）

- 採取: 2026-12-23 21:12 JST（`inventory.sh` を `ssh mac200 'zsh -s'` で 1 回実行、実行者 claude-cli uid=503）
- 生ログ: `.scratch/sb-d/evidence/inventory-20261223-2112.log`（984 行、末尾 `inventory_exit=0`）、`.scratch/sb-d/evidence/npmview-20261223-2111.log`（手元 Mac の `npm view`）
- 凡例: 【観測】=ログで見た事実（根拠は生ログの節名）。【推測】=観測からの推論。mac200 では読み取りのみ実施。

## 1. 起動設定（job ごと）

| 項目 | io.agent-hand.superbash-release | io.agent-hand.release-service | io.agent-hand.superbash-bantou |
|---|---|---|---|
| domain / 種別 | system / LaunchDaemon | system / LaunchDaemon | gui/501（koube）/ LaunchAgent |
| user | test | _sbrelease | koube |
| plist | /Library/LaunchDaemons/io.agent-hand.superbash-release.plist（root:wheel 644, 1288B, 2026-12-23 08:28:11, sha16 d0620a5ef03e0630） | /Library/LaunchDaemons/io.agent-hand.release-service.plist（root:wheel 644, 1121B, 12-22 13:32:23, sha16 890381a13651b45f） | ~koube/Library/LaunchAgents/io.agent-hand.superbash-bantou.plist（koube 600, 1201B, 12-06 07:07:44, sha16 41c4d118d40ed2a8） |
| ProgramArguments | `/opt/homebrew/bin/npx -y superbash@0.4.2 --host 127.0.0.1 --port 7391 --allow-cmd release file:/var/db/superbash-release/pkg/superbash-bantou-0.9.0.tgz` | `/opt/homebrew/bin/node /var/db/superbash-release/pkg/package/service/dist/release-service.mjs` | `~/.local/share/superbash/deployments/20261206-063922/superbash <同>/toolset --host 127.0.0.1 --port 17391` |
| Env key（値は masked） | PATH, HOME(/Users/test), RELEASE_SERVICE_SOCKET(=/var/db/superbash-release/run/sign.sock) | PATH, HOME(/var/db/superbash-release/home), RELEASE_SERVICE_CONFIG(=/var/db/superbash-release/etc/config.json) | PATH, HOME, BANTOU_UPDATER_KEY_PASSWORD（値は出さない） |
| KeepAlive / RunAtLoad | true / true | true / true | true / true |
| pid / 状態 | 84518（npm exec）→ 84534（node .bin/superbash）→ 84535（本体）、runs=1、never exited | 84457、runs=6、last exit 0 | 27327、runs=1、never exited |
| 待受 | 127.0.0.1:7391（pid 84535） | 127.0.0.1:8443 | 127.0.0.1:17391 |
| 起動時刻 | 12-23 08:28:11〜13 | 12-23 08:28:04 | 12-06 07:08:02 |
| log | entry/superbash.{out,err}.log（test 所有） | log/service.{out,err}.log | ~/Library/Logs/superbash-server.{out,err}.log |

根拠: 節 `launchd_system_jobs` / `launchd_koube_agents` / `listeners_and_origin`。
他の system plist: jp.grrow.vault-mcp-relay（user claude-cli、`node /Users/claude-cli/vault-mcp-relay/relay.mjs`、引数 flag なし、pid 4412）、jp.grrow.host-agent、jp.grrow.openspec-mcp（root 600、中身は読んでいない）。

### launchd 管理外の LAN 待受（孤児）【観測】
| pid | 待受 | 起動引数（要点） | 親 | launchd 逆引き |
|---|---|---|---|---|
| 23922 | 192.168.1.200:17392 | `~koube/.npm/_npx/c2f6c85d810f217f/node_modules/superbash-darwin-arm64/bin/superbash /var/folders/3w/…/T/bantou-mcp-8yzs6h5w/toolset --allow-cmd macbuild --host 192.168.1.200 --port 17392`（12-06 05:59:07） | ppid 1 | system/gui いずれにも一致なし |
| 26590 | 192.168.1.200:17393 | `~koube/.local/share/superbash/deployments/20261206-063922/superbash …/toolset --allow-cmd macbuild --host 192.168.1.200 --port 17393`（12-06 06:45:40） | ppid 1 | 一致なし（plist なし） |

【推測】ppid 1 かつ launchd 一致なしなので nohup 等で手動起動された孤児。deployments の `server-lan-17393.stdout`（12-06 06:45）が起動記録と見られる。再起動・reboot で消え、自動復帰しない。

## 2. 版

| 対象 | 版 | 場所 / 根拠 |
|---|---|---|
| node / npm / npx | v26.8.2 / 11.19.1 / 11.19.1、registry https://registry.npmjs.org/ | `meta` |
| 7391 稼働の superbash 本体 | superbash 0.4.2、superbash-darwin-arm64 0.4.2 | `/Users/test/.npm/_npx/c2f6c85d810f217f`（test:staff 755, 12-23 08:28:13）の package.json |
| 7391 の toolset | superbash-bantou 0.9.0（ローカル tgz。`.manifest/toolconfig.json` の version は undefined） | /var/db/superbash-release/pkg/superbash-bantou-0.9.0.tgz（_sbrelease 644, 209397B, 12-23 08:28:03, sha256 f1179777834a55abe5cb91e4aa7184853d3fe1d3230cbbf4a691afbac9f1464b）。pkg/package/package.json も 0.9.0 |
| 17391 / 17393 の本体 | deployments/20261206-063922/superbash（koube 755, 7479664B, 12-06 06:39:25, sha16 7699cb0f7e9985a7）。内部の superbash 版は未取得 | `versions` |
| 17391 / 17393 の toolset | superbash-bantou **0.7.0**（deployments/…/toolset/package.json）。toolset.tgz 139630B | 同上 |
| 17392 の本体 | superbash 0.4.2 / darwin-arm64 0.4.2（~koube/.npm/_npx/c2f6c85d810f217f、12-06 06:40:44） | 同上 |
| 17392 の toolset | superbash-bantou 0.7.0（/var/folders/…/bantou-mcp-8yzs6h5w/toolset） | 同上 |

### registry との照合【観測】
| パッケージ | registry（npm view, 2026-12-23 21:12） | mac200 cache の package-lock | 結果 |
|---|---|---|---|
| superbash@0.4.2 | integrity sha512-6txlKs1b…PhShA==、shasum 9aef1739ed2948cd858f6bc41504f634a09bebcf | test / koube / claude-cli の c2f6c85d810f217f すべて resolved が registry.npmjs.org の同 URL、integrity 同値 | 一致 |
| superbash-darwin-arm64@0.4.2 | integrity sha512-3vClifAZ…pM6A==、shasum 7607a63e33ee5875a1ed5199b185229a62851e40 | lock の integrity 同値 | 一致 |
| superbash-bantou | **E404（未公開）** | lock は `file:../../_superbash/…` のローカル | 照合不能 |
| superbash の公開版 | 0.0.0-stage, 0.1.0, 0.1.1, 0.1.2, 0.2.0, 0.3.0, 0.4.1, 0.4.2（latest=0.4.2）。darwin-arm64 も同系列 | — | 現行は latest と同じ |

照合方法: `~/.npm/_npx/<hash>/package-lock.json` の `node_modules/superbash` の resolved/integrity と `npm view superbash@0.4.2 dist.integrity` を比較。cache 内 tarball の再ハッシュは未実施。

## 3. LAN 接続 URL と利用者

| URL | 待受 | 起動元 | toolset 版 | allow-cmd | 確立済み接続 | 判定 |
|---|---|---|---|---|---|---|
| http://192.168.1.200:17392/mcp | LAN | 孤児（launchd 外）、uid 501 | 0.7.0（/var/folders の一時 dir） | macbuild | 0（採取時） | LAN 公開、一時 dir 由来 |
| http://192.168.1.200:17393/mcp | LAN | 孤児（launchd 外）、uid 501 | 0.7.0 | macbuild | 0 | LAN 公開 |
| http://127.0.0.1:7391/mcp | loopback | LaunchDaemon（system, user test） | 0.9.0 | release | 0 | 別 Mac から直接届かない |
| http://127.0.0.1:17391/mcp | loopback | LaunchAgent（gui/501） | 0.7.0 | なし | 0 | 別 Mac から直接届かない |

【観測】
- LAN address に待受けている superbash は 17392・17393 のみ。7391 と 17391 は 127.0.0.1 のみ。
- relay・proxy・pf rdr の経路は見つからなかった（pf は anchor 宣言のみ、独自 rdr 規則なし）。vault-mcp-relay は引数 flag なし。LAN で他に待受: sms-relay 192.168.1.200:3920、*:22、*:3031、*:445、*:5900。
- 手元 Mac の `r4-deploy/*.mjs`・`r7-binone/remote-release.mjs` は `ssh -L 17391:127.0.0.1:7391` 等を使う。【推測】別 Mac が 7391 に届く既存手段は SSH ポート転送で、LAN 直 URL ではない。
- port 引数を持つ process は 16 本（koube 13：claude 10 + superbash 3、test 3）。
- 「別 Mac が実際に使う既存 LAN の MCP URL」: **LAN で到達可能な URL は 17392 と 17393 のみ**で、いずれも launchd 管理外。確立済み接続は採取時点で 0 のため、実際の利用者は未確認。

### クライアント側設定（手元 Mac、21:12）【観測】
| 場所 | 定義名 | URL |
|---|---|---|
| ~/.claude.json project `/Users/koube/work/orchestration/bantou` | openspec | http://192.168.1.200:3000/mcp（superbash ではない） |
| ~/.codex/config.toml, ~/.claude/settings*.json, Claude Desktop config | 該当なし | — |
| 作業 dir の `r4-deploy/remote-*.mjs`, `r7-binone/remote-release.mjs` | script 内定数 | http://127.0.0.1:17391/mcp, :17392/mcp（SSH -L 経由）。superbash-core README は 127.0.0.1:7391 |

## 4. 配布元と配備記録（時系列）

| 時刻 | 事象 | 根拠 |
|---|---|---|
| 11-21〜11-23 | superbash 0.1.2/0.2.0/0.3.0/0.4.1 と superbash-bantou 0.1.0〜0.6.3 のローカル tgz が koube の npx cache に作られた | `versions`（cache mtime） |
| 12-06 05:59 / 06:40 / 06:45 / 07:08 | 17392 孤児起動 / 0.4.2 cache 作成 / 17393 孤児起動 / LaunchAgent(17391) 起動 | ps, cache mtime, deployments |
| 12-22 07:15 | r7: release 系 plist 配備、0.7.0 tgz | r20-backup の plist |
| 12-22 07:15〜12-23 00:20 | 0.9.0 の名前で tgz を差し替え（pre-073ab6a, d102ef7, ad52e1e, d43d3f6, 3c1b59c, r10s） | `rollback_materials` |
| 12-23 06:55 | claude-cli / test の npx cache に superbash 0.4.2 作成 | cache mtime |
| 12-23 08:28 | r10 切替: entry plist を sign.sock に変更、tgz 差し替え、両 daemon 再起動 | plist mtime, `r10-prod-switch.sh` |

### 認可済み配布元の整理
| 構成要素 | 取得元 | 証拠 | Issue「既存 npx/launchd の方式で正規配布元から取得」への該当 |
|---|---|---|---|
| superbash 0.4.2 / darwin-arm64 | npm 公開 registry | lock の resolved、integrity が `npm view` と一致 | **当たる** |
| 起動方式 | LaunchDaemon + `npx -y superbash@<固定版>` | plist | **当たる** |
| toolset（superbash-bantou 0.9.0） | `file:/var/db/superbash-release/pkg/…tgz`（ローカル、npm 未公開 E404） | plist、registry E404 | **当たらない**。同名 0.9.0 を複数回差し替えており、版番号で同一性を保証できない（sha256 で識別） |
| 17391/17393 の deployments 本体 | ローカル配備（実行ファイル + toolset.tgz） | deployments dir | **当たらない** |
| 17392 | ~koube npx cache の本体 + /var/folders 一時 toolset | ps | 本体は当たる、toolset と起動方式（孤児）は当たらない |
| GitHub Releases | mac200 上に利用の証拠なし | — | 未確認 |

## 5. 台帳（/var/db/superbash-release/data）

| 項目 | 値 |
|---|---|
| 形式 | SQLite（WAL）。ledger.sqlite（_sbrelease 600, 155648B, 12-23 08:28:04, sha16 e2dba7b98f5fab58）、-wal（144232B, sha16 eac3588cffbba210）、-shm（32768B, sha16 6aaae1d7cfeb5b5c） |
| 他 | incoming/、uploads/、work/（いずれも 700） |
| テーブル件数 | uploads 61、jobs 58、audit 246、downloads 1 |
| jobs 主体×状態 | r10-sign succeeded 1 / r4-remote failed 18 / r4-remote succeeded 39（計 58） |
| project | jobs の distinct project 13。config の projects は 12 |
| 直近更新 | jobs.max(updated_at)=2026-12-22T23:28:20Z（JST 12-23 08:28:20）。未完了 job 0 |
| 設定 | config.json（600, 14304B, 12-23 08:28:04, sha16 88fe6c2007577882）。sockets remote.sock(r4-remote, 666)・sign.sock(r10-sign, 600)、policies=[r10-sign]、listen 127.0.0.1:8443 |
| run/ | remote.sock srw-rw-rw-、sign.sock srw-------。ACL に user:test。test から両 sock connect_ok、nobody は EACCES |

## 6. 署名鍵（存在のみ。中身は読んでいない）

| path | owner / mode / size / mtime |
|---|---|
| etc/signing/release.keychain-db | _sbrelease 600 / 25892B / 12-22 22:34:27 |
| etc/signing/keychain.secret | _sbrelease 600 / 48B / 12-22 22:34:26 |
| etc/signing/.fl52DE1741、home/、setup-home/ | 400 の 0B ファイル、700 の dir |
| etc/signing.synthetic/（同構成。release.keychain-db 25920B） | _sbrelease 600/700, 12-22 13:35 |
| etc/updater/bantou.key | _sbrelease 600（ACL あり）/ 348B / 12-22 14:24:35 |
| etc/updater/synthetic.key | _sbrelease 600 / 246B / 12-22 14:07:42 |
| etc/upload.key / upload.crt | _sbrelease 600 241B / 644 599B（12-22 07:14） |
| /usr/local/libexec/superbash-release/ | root:wheel 755。release-keychain 34432B、release-keychain-setup 3685B、.mjs 16593B、.json 367B（12-22 17:23） |

証明書指紋（既公開 sha256 `694940AF…72FA` との一致）は今回未取得（keychain の中身を読まない方針）。

## 7. rollback 資材と手順

| 控え | 切替 | 時刻 | sha16 |
|---|---|---|---|
| pkg/superbash-bantou-0.9.0.tgz.pre-073ab6a | 0.9.0 差替え前 | 12-22 13:32 | b628d659d6c44369 |
| …pre-d102ef7 | 〃 | 12-22 14:00 | 2b9ec7464389085f |
| …pre-ad52e1e | 〃 | 12-22 16:18 | 193d7fd3f11b4dfb |
| …pre-d43d3f6 | 〃 | 12-22 16:23 | 6bdc4abbe8c424e4 |
| …pre-3c1b59c | 〃 | 12-22 17:23 | 1f5310c3c115c346 |
| …pre-r10s | r10 切替直前の tgz | 12-23 00:20 | 324a8e5982bdf770 |
| …0.7.0.tgz.pre-r7 | r7 | 12-22 07:15 | 7c22cad094e5d8ee |
| pkg/package.pre-{073ab6a,d102ef7,ad52e1e,d43d3f6,3c1b59c,r10s,r20} | 展開済み dir の控え（7 つ） | 12-22 08:22〜12-23 00:20 | dir のため sha なし |
| etc/config.json.pre-r10s / .pre-r7 | r10 / r7 | 12-22 14:24 / 07:20 | 6566809e6dc46d23 / 30889729b766b21f |
| etc/entry.plist.pre-r10s | r10 の旧 entry plist（1291B） | 12-23 08:28:03 | 0f4d82c90ce884e8 |
| etc/run-acl.pre-r10s | run ACL（28B） | 12-23 08:28:03 | 2afdd5caa0c6b6ab |
| /var/db/superbash-release.r20-backup/（root 700） | r20 前後の config/plist/keychain-setup 等 | 12-22 07:15〜17:41 | 例: superbash-release.plist 73d2a0cac0e41dbe |
| koube LaunchAgent `.backup-chag49qa` | 12-06 変更前（1095B） | 12-06 07:07 | ddadb2d323f5d767 |
| deployments/20261206-063922/launchagent.before.plist | 同上（1068B） | 12-06 06:40 | — |

- 既存の戻し手順: `~claude-cli/r10-sock-stage/r10-sock.sh`（rollback サブコマンド）、`r10-sock-rb.sh`、`r10-prod-switch.sh`、`r10-entry-stage/r10-entry.sh`、`r4-stage/switch.sh` / `swap-pkg*.sh`、手元 `r20-deploy/*.sh`、`ops/r10/*.sh`。前提: sudo -n、`io.agent-hand.*` の再 bootstrap、config/plist/tgz の控えが残っていること。今回は一切実行していない（status も未実行）。
- plist を別の固定版へ変えた場合に旧へ戻す材料【観測】: 旧 plist（etc/entry.plist.pre-r10s、r20-backup の plist）と旧 tgz（上表）が残っている。test の `_npx` には 0.9.0 ローカル 2 件・0.7.0 1 件・c2f6c85d810f217f(0.4.2) が残存。【推測】superbash 本体は `npx -y` で registry から再取得できるが、toolset の file: tgz は消えると戻せない。
- 注意: 同名 `…0.9.0.tgz` は sha で識別する。`r10-sock-stage` にも `…tgz.new` が 2 種（209397B / 209187B）ある。

## 8. 稼働影響の材料

| 項目 | 値 |
|---|---|
| 未完了 job | 0 |
| 確立済み接続 | 全 port で 0（採取時点） |
| port 引数を持つ process | 計 16 本（koube 13、test 3） |
| log | entry/superbash.out.log 150B（12-23 08:28:14）、err 0B。service.err.log 870B（08:28:04）、service.out 0B。内容は claude-cli で permission denied のため行数・エラー有無は未取得 |

## 9. 検査コマンド一覧（すべて読み取り）
`ssh mac200 'zsh -s' < ops/sb-d/inventory.sh`（plist 読み出し、`launchctl print/list`、`lsof -nP -iTCP`、`ps`、`stat`/`ls`、`shasum -a 256`、sqlite 読み取り専用 SELECT、pf 表示）。手元: `npm view`（versions, dist-tags, dist）、`rg`/`grep` による設定検索。

## 10. 未確認・矛盾点
1. 別 Mac が 17392/17393 を実際に使っているか: 確立済み接続 0 のため断定不可。必要なもの: 別 Mac 側の MCP 設定、または繰返し採取。
2. inventory.sh の欠陥: (a) `lan_ip` が空、(b) `launchctl print` の引数不正で "print: bad option: -" が出る（pid 逆引きは `launchctl list` で機能）、(c) log が sudo なしで permission denied のため行数・エラー件数が空。次版で修正（sudo -n の読み取り）。
3. 台帳の distinct project 13 と config の projects 12 の差（原因未確認）。
4. 17391/17393 の deployments 本体 superbash の版、cache 内 tarball の再ハッシュ、証明書指紋との照合は未実施。
5. 7391 を LAN に出す relay/pf の有無: openspec-mcp plist（root 600）が読めておらず完全には否定できない。
6. 同名 0.9.0 tgz が 7 世代あり、現行は sha256 f1179777… で識別する。
7. 引継ぎ: `docs/handoff.md` は書込み先制限のため未更新。メイン担当による追記が必要。
