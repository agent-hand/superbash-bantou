# SB-D の検証証跡（2026-12-23 採取分）

生 log の正本は手元の作業ディレクトリ（repo の外の `.scratch/sb-d/evidence/`）に在る。この dir には次の 2 種類だけを置く。

- `RAW-MANIFEST.tsv`: 生 log 全 15 件の sha256・byte 数・行数・名前。sha256 は伏せる前の生 log の値で、手元の正本と照合できる。
- `*.log`: 手元の Mac で採った log の写し（`in_repo=redacted` の行）。home の user 名、一時 dir の path、LAN の IP、手元の hostname を伏せてあるので、byte 数と sha256 は一覧の値と一致しない。

## repo に置いていない物（`in_repo=no`）

- `inventory-*.log`・`snapshot-plan-*.log`: 署名用 Mac の読み取り結果。構成・path・台帳の件数を含むので、public の repo には置かない。要約は `../inventory.md` と `../HANDOFF.md` に在る。
- `inventory-20261223-214707.err`: 0 byte。

## 読む時の注意

- `isolate-start-*.log` の toolset は tag ではない commit（`a00aead`・`55d9b58`）で、配備対象の取得・照合としては数えない。
- `isolate-start-20261223-2129.log`・`-212932.log`・`isolate-start-targz-*.log` は失敗の記録（result=FAILED）で、原因と修正は `../HANDOFF.md` の該当の節に在る。
- 署名用 Mac での書き込みを伴う試験、切替、別 Mac からの実測の log は無い（未実施）。
