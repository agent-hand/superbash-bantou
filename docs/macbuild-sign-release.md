# macbuild の署名リリース（一時 URL とキー）

状態: 0.7.0 の実装の契約。作業ツリーに upload/release を実装し、darwin 上の全テストは 112 件中 pass 111 / fail 0 / skip 1。実在の identity による署名・GitHub への公開は未検証。この文書と違う動きをしない。

## 目的

リモートのセッションは mac200 の署名 identity を持たない。identity は mac200 の host の設定だけが持つ。リモートが作った `.app` を mac200 に渡し、その identity で署名し、GitHub の release まで行う。

## 転送と参照の決め

一時 URL を発行する仕組みは、superbash にもこの toolset にも今はない。無いから作らない、は否。発行がこの話の肝で、作る。

`upload` は一時 URL と短いキーを発行する。リモートは URL に zip を POST する。mac200 の `release` にはキーを渡し、受信済みの zip をローカルで参照する。同じ mac200 へ HTTP で取り直さない。

URL の末尾の長い乱数文字列は、URL を知る相手だけがアップロードできるようにするためのもの。短いキーとは別物である。短いキーを HTTP の認証に使わない。

呼ぶ側が元から持つ http/https の成果物 URL を `release` に渡す用途は残す。URL を既に持っている前提だけに狭めない。

zip をコマンドに直接渡す案は今回は採らず、一時 URL への POST で進める。

`macbuild sign` の今の契約（手元の path を 1 回 codesign する。リリースしない）は、この版では変えない。その契約を `release` に流用しない。渡した `.app` を 1 回だけ署名するのは、この用途では否。中の code が未署名か別の identity のまま残り、`--verify --deep --strict` が通らない。

## 誰が何をするか

- 署名と `gh` は mac200 で動く process が行う。identity と GitHub の認証は host の設定と host の `gh` だけ。引数、出力、URL、log に出さない。
- 一時 URL とキーを発行するのは、mac200 上の macbuild の新しい葉。superbash 本体はこの作業ディレクトリに無く、汎用の一時 URL も今はない。本体に機能が無いことを理由に発行を落とさない。superbash 本体の改造はこの文書の範囲外。
- 葉は 2 つ。1 つにまとめない。URL はリモートへ渡すアップロード先。キーは mac200 内の保存物を参照するためのもの。呼ぶ側が、そのキーとリリースに要る引数を `release` に渡す。

## 葉 `upload`

呼ぶ名前は `macbuild upload`。background で呼ぶ（TTL までプロセスが残る）。

1. 一時の HTTP の受け口を開き、URL と短いキーを発行する。
2. 受信を待たずに stderr に `macbuild: upload: <url>` と `macbuild: upload-key: <key>` を各 1 行出す。stdout は今までどおり、終わった時の JSON 1 つだけ（先出しの JSON は出さない）。background の出力 file は stderr も含むので、呼ぶ側は開始直後のこの 2 行を読む。
3. zip を 1 回だけ受ける（POST）。2 回目は拒否。
4. 検査して保存し、キーで受信済み zip を参照できる状態にする。URL は POST 用であり、zip を GET で配布する受け口は作らない。
5. TTL で閉じる。受けていれば終了 0、受けていなければ終了 1（`error` は `upload-timeout`）。保存した zip とキーの対応情報を消す。

URL:

- 形は `http://<host>:<port>/<token>`。token は 32 byte の乱数を hex にしたもの。query も fragment も付けない。
- identity、repo、tag、手元の path、短いキーは URL に入れない。
- `--listen <host:port>`。port が 0 なら空いている port。既定は `127.0.0.1:0`（同じ機械のテスト用）。リモートから上げるには、リモートから届くアドレスを `--listen` で渡す。
- listen が `0.0.0.0` または `::` のとき、`--advertise <host>` が無ければ URL を作らず終了 2。届く名前を推測しない。
- TLS はしない。証明書を host の設定に置かない。token が唯一の HTTP 側の認証。経路が信用できないなら、呼ぶ側が Tailscale や SSH トンネルの上で listen する。firewall は変えない。
- TTL の既定は 60 分（`--ttl` は秒）。最大の大きさの既定は 4 GiB（`--max-bytes`）。どちらも引数で、設定の file には置かない。
- 保存先は `$TMPDIR` の下（sandbox の write が許す範囲）。TTL で消す。

キー:

- URL の token とは別に発行する、短いローカル参照用の ID。同じ mac200 の同じ実行ユーザーが使う。HTTP では受け付けない。
- 別プロセスの `release` が解決できるよう、キーと保存物の対応を所有者だけが読み書きできる一時領域に置く。渡されたキーをそのまま任意の file path として扱わない。
- キーは受信前に発行するが、保存物を参照できるのは zip の受信と検査が完了したあと。不明・未受信・期限切れのキーは `release` で終了 2。受信完了を待つ機能は作らない。
- 終わった時の JSON に `uploadKey` として残してよい。URL の token と同じ伏せ方は要求しない。ただし、キーだけで HTTP のアップロードやダウンロードができてはならない。
- キーの具体的な文字種・長さ・衝突時の扱いと、対応情報の配置・更新手順は、後述の「実装前に固定した手順」に従う。

zip:

- 中の `.app` は 1 つ。`..`、絶対 path、展開先の外へ出る symlink は拒否（終了 2）。
- `.app` 以外（dmg 単体など）は受けない。

終了 code: 0 受けた、1 受信・bind・制限・timeout、2 引数・advertise 不足・zip の形、4 darwin 以外。codesign と `gh` は要らない。

token を出すのは stderr の URL の案内の 1 行だけ。終わった時の JSON の `uploadUrl` は token を伏せる。後の失敗 message も伏せる（`<upload-token>`）。キーの案内に token は含めない。

## 葉 `release`

通常の呼び方は `macbuild release <key> …`。元から持つ成果物 URL の場合は、同じ positional にその URL を渡す。

引数:

- `source`（必須、positional）は、`upload` が発行したキー、または呼ぶ側が元から持つ http/https の成果物 URL のどちらか 1 つ。
- キーの場合はローカルの受信済み zip を参照する。URL を復元したり、`upload` の HTTP サーバーから GET したりしない。キーを file path として受け付けない。
- URL の場合は http か https。userinfo、query、fragment は不可（publish の URL 検査と同じ）。この URL から zip を取る。
- 署名: `entitlements`、`noTimestamp`。意味は `macbuild sign` と同じ。
- リリース: `repo`、`tag`（必須）。任意で `title`、`notesFile`、`target`、`draft`、`prerelease`。意味は `github release create` と同じ。`assets` は渡させない。署名した zip をこの葉が 1 つ付ける。flag の綴りは `github release create` の spec.in を写す。この文書では flag 文字列を新しく発明しない。
- Gitea は無い。GitHub だけ。

流れ:

1. darwin でなければ終了 4。
2. 入力を検査する。キーなら、有効期限内かつ受信・検査済みの zip を `release` 自身の作業領域に確保する。URL なら、検査して zip を取る。既定の上限はどちらも 4 GiB（`--max-bytes`）。取得後の処理が upload の TTL による削除と競合しないようにする。確保と競合回避は「実装前に固定した手順」。
3. zip の検査は `upload` と同じ。
4. 署名は下の「署名の範囲」。外側の `.app` を 1 回 codesign するのでは終わらない。確かめは外側に `codesign --verify --strict --deep`。中の code が一つでも期待の種類（identity なら certificate、無ければ adhoc）でなければ失敗。
5. 署名済みの `.app` を zip に戻す。
6. host の `gh` で release を作る。asset はその zip。`gh` が無いときは終了 4。
7. 出力の release の URL は `gh` が返した物だけ。`https://github.com/...` を組み立てない。

公証と staple はしない。この asset は、他の Mac の Gatekeeper を通らない。公証を足すのは別の決めである。資格の渡し方は今 `macbuild tauri` にしか無い。

失敗:

- 不明・未受信・期限切れのキーは終了 2。待たずに失敗する。
- 署名の後に release が失敗しても、署名済み zip の path は結果に残す。消さない。終了 1。upload の TTL による削除対象にも含めない。
- 既にある release への上書きはしない。`gh` が失敗したら終了 1。
- codesign の失敗 message は今の sign と同じく伏せる。url の token も伏せる。入力の url を stderr にそのまま出さない。

終了 code: 0 署名の確かめが通り release ができた、1 取得・署名・確かめ・`gh` の失敗、2 引数・キーの形や状態・URL の形・zip の形・notes や対象の file が無い、4 darwin 以外・codesign が無い・`gh` が無い・host の設定の誤り。

stdout は JSON 1 つ。`ok`、`signing`、`verified`、`signature`、`asset`（署名済み zip の path）、`release`（`gh` が返した url。無ければ null）。identity も token も入れない。

## 署名の範囲

外側だけ署名する、は否。前の文は誤り。取り消す。

リモートが作った `.app` の中（実行 file、dylib、framework、ネストした `.app`、PlugIns、XPC）は、mac200 の identity で署名されていない。外側だけ `--force --sign` すると、中は未署名か別 identity のまま残る。

`codesign --deep --sign` も使わない。署名の順が逆になり、一部の code を落とす。

署名するものは、zip の `.app` の中の code object。Mach-O（実行 file と dylib）と、bundle（`.framework`、`.app`、`.xpc`、`.appex`、`.plugin`）。深い方から署名し、最後に外側の `.app`。

各 code の引数は今の sign と同じ種類だけ。`--preserve-metadata=entitlements,flags,runtime`。hardened runtime は無条件には付けない。identity のときだけ timestamp。`noTimestamp` なら `--timestamp=none`。ad-hoc は timestamp を付けない。外側に渡した `entitlements` は付けるのは外側の `.app` だけ。中には付けない。

未署名の code に `--preserve-metadata` を付けると codesign が失敗する。その code だけ preserve を外し、同じ identity で署名する。flag を足しはしない。

公証と staple は、この版でもしない。中まで署名しても、この asset は他の Mac の Gatekeeper を通らない。

## 秘密と起動

- 子 process は引数の配列。shell を通さない。
- 子の環境は `scrubEnv`。親の `APPLE_*` と `TAURI_SIGNING_*` は渡さない。
- identity は設定から codesign に渡すだけ。
- listen のアドレスも成果物の URL も、設定の file には置かない。呼ぶ時の引数で渡す。キーと保存物の一時的な対応情報は host の設定 file とは別物。

## 排他

`macbuild tauri` の lock は取らない。同じ listen に 2 本目が bind できなければ終了 1。待たない。

## 呼ぶ順

1. mac200 で `macbuild upload` を background。`--listen` に、リモートから届くアドレスを渡す。
2. 出力の `macbuild: upload: <url>` と `macbuild: upload-key: <key>` を読む。
3. リモートが `.app` を zip にして、その URL に POST する。送信と検査の成功を確認する。
4. mac200 で `macbuild release <key>` に `repo`・`tag`（と署名・release の任意引数）を渡す。TTL 内に保存物を確保する。
5. 結果の release の URL は `gh` の戻りだけを使う。

## 実装前に固定した手順

ここより外の手順を code で足さない。

キー:

- 16 byte の乱数を hex にした 32 文字。文字種は `[0-9a-f]` だけ。URL の token（32 byte、64 文字の hex）とは長さも別。
- 正規表現に合わない文字列はキーでない。file path として解かない。
- 衝突（同じキーの dir がある）なら掲き直し、8 回でだめなら終了 1。

一時領域:

- 配置は `$TMPDIR/superbash-bantou-upload/`。無ければ作り、権限は `0700`。
- キー 1 つが `$TMPDIR/superbash-bantou-upload/keys/<key>/`（`0700`）。中は `meta.json` と、受信後の `payload.zip`（どちらも `0600`）。
- `meta.json` は `{ "state": "pending"|"ready", "expiresAt": <epoch ms> }` だけ。token、URL、identity は書かない。host の設定 file にも書かない。
- 発行直後に `pending` を書く。zip の受信と検査が通った後だけ `ready` に更新する（一時 file を書いてから rename）。
- TTL でこの dir を消す。`release` の作業 dir は別の `$TMPDIR/superbash-bantou-release-<random>/` で、upload は消さない。

キーの確保:

- `release` は `ready` かつ `expiresAt` が未来のときだけ、`payload.zip` を自分の作業 dir へ `copyFile` する。元の file は消さない（消すのは upload の TTL だけ）。
- コピー中に元が消えていたら終了 2。待たない。確保後の作業物と署名済み zip は upload の削除と無関係。
- 不明・`pending`・期限切れは終了 2。

zip:

- 一覧と展開と再 zip は Node の `zlib` で行う。`unzip` も `ditto` も使わない（偽の PATH で消えるため）。圧縮は store（0）と deflate（8）だけ。zip64・暗号・それ以外の圧縮は終了 2。
- 名前の段に `..` か `.` がある、絶対 path、`\` 、空の段、展開先の外へ出る名前は終了 2。Unix mode が symlink（`0120000`）なら終了 2。展開で symlink は作らない。
- 頂が同じ 1 つの `Name.app/` でない zip は終了 2。dmg 単体はこれに合わない。

署名の辿り方:

- code object は、Mach-O（先頭 4 byte が `FEEDFACE` `FEEDFACF` `CEFAEDFE` `CFFAEDFE` `CAFEBABE` `BEBAFECA`）と、拡張子が `.framework` `.app` `.xpc` `.appex` `.plugin` の dir だけ。この一覧以外の拡張子は足さない。
- 外側の `.app` 以外を path が深い順に署名し、最後に外側。
- 未署名は `codesign -dv` の出力に `code object is not signed at all` があること（今の `parseDescribe` が `unsigned` にする）。その code だけ `--preserve-metadata` を外す。他の flag は足さない。
- 確かめは今の `verify`（dir なら `--verify --deep --strict --verbose=2`）。中の code を一つずつ `describe` し、期待の種類でなければ失敗。

`gh`:

- argv の意味は publish の `releaseCreate` と同じ。`release` `create` `<tag>` `<署名済み zip>` `--repo=` `--title=` 、notes があれば `--notes-file=` 無ければ `--notes=` 、あれば `--target=` `--draft` `--prerelease`。flag の綴りは manifest の `github release create`。`--assets` は使わない。
- URL の取得でリダイレクトは追わない。終了 1。取得の message に入力 URL は出さない（`<url>`）。

listen:

- `<host>:<port>`。IPv6 は `[host]:port`。`0.0.0.0` と `::` は `--advertise` が無ければ終了 2。
- URL は scheme・host・port・token を実行時に繋ぐ。source に `http://` の直後が英数の定数を置かない。

## 版と名前

- 葉の名前は `upload` と `release`。`macbuild sign` は残す。
- 版は 0.7.0（葉が増える）。package と manifest、および両 CLI の version を合わせる。

## 実装と整合させる既存の固定

- `.manifest/toolconfig.json` の葉、usage、exitCodes。
- `tests/spec.test.js` の葉の名前の配列と version `0.7.0`。
- `tests/citty.test.js` の引数の照合。
- `tests/static.test.js`。source に `http://` の直後が英数の定数を置かない。scheme は実行時に host・port・token と繋ぐ。
- README の葉の表。

## この文書が意図して範囲外にしたもの

- 公証・staple。上の決めは「しない」。変えるなら文書を直してから実装する。
- notes の本文をリモートから文字列で渡すこと。この版は `notesFile`（mac200 上の path）だけ。
- upload の寿命を release の成功に束縛すること。この版は TTL で閉じる。キーで使う場合は TTL 内に保存物を確保する。
- 署名済み zip の一時 HTTP 配布。配送は GitHub の release asset だけ。
- Gitea。
- superbash 本体への汎用アップローダ。
