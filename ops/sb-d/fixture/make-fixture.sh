#!/bin/sh
# 未登録の合成 CLI `sbd-hello` の cli-archive 入力 zip を作る（Git 不要・署名しない）。
# 使い方: make-fixture.sh --version <版> [--nonce <文字列>] [--out <dir>] [--universal]
#   zip の形: sbd-hello-<版>/sbd-hello（頂が 1 つの dir。service の受付検査 layout=dir に合わせる）
#   --nonce 省略時は時刻由来 → 毎回違う sha256（再要求・重複排除の試験用）。
#   同じ --version と --nonce なら同じ中身を再現する（zip 内の時刻も固定）。
# stdout: 1 行 JSON {name,version,nonce,arch,bytes,sha256,zip,linker_adhoc}。説明は stderr。
set -eu
here=$(cd "$(dirname "$0")" && pwd)

usage() {
  echo 'usage: make-fixture.sh --version <v> [--nonce <s>] [--out <dir>] [--universal]' >&2
  exit 2
}
die() { echo "make-fixture: $1" >&2; exit 1; }

version=''; nonce=''; out=''; universal=0
while [ $# -gt 0 ]; do
  case "$1" in
    --version) [ $# -ge 2 ] || usage; version=$2; shift 2 ;;
    --nonce) [ $# -ge 2 ] || usage; nonce=$2; shift 2 ;;
    --out) [ $# -ge 2 ] || usage; out=$2; shift 2 ;;
    --universal) universal=1; shift ;;
    -h|--help) usage ;;
    *) echo "未知の引数: $1" >&2; usage ;;
  esac
done
[ -n "$version" ] || usage
case "$version" in *[!0-9A-Za-z._-]*) die '--version は英数字と . _ - だけ' ;; esac
[ -n "$nonce" ] || nonce="t$(date -u +%Y%m%d%H%M%S)p$$"
case "$nonce" in *[!0-9A-Za-z._-]*) die '--nonce は英数字と . _ - だけ' ;; esac
[ -n "$out" ] || out=$PWD/sbd-fixture-out
mkdir -p "$out"
out=$(cd "$out" && pwd)
case "$out" in *[\"\\]*) die '--out に " や \ は使えない' ;; esac

work=$(mktemp -d "$out/.stage.XXXXXX")
trap 'rm -rf "$work"' EXIT
name=sbd-hello
top=$name-$version
mkdir -p "$work/$top" "$work/b"
bin=$work/$top/$name

build() { # $1=arch $2=出力
  clang -arch "$1" -O1 -DSBD_VERSION="\"$version\"" -DSBD_NONCE="\"$nonce\"" -o "$2" "$here/sbd-hello.c"
}

if [ "$universal" = 1 ]; then
  build arm64 "$work/b/arm64"
  build x86_64 "$work/b/x86_64"
  lipo -create -output "$bin" "$work/b/arm64" "$work/b/x86_64"
  tag=universal
else
  build arm64 "$bin"
  tag=arm64
fi
chmod 755 "$bin"

# 手元で起動して、埋め込んだ版と nonce が出る事を確かめる
got=$("$bin")
[ "$got" = "$name $version $nonce" ] || die "起動の出力が違う: $got"

arch=$(lipo -archs "$bin" | tr ' ' ',')
adhoc=false
if codesign -dv "$bin" 2>&1 | grep -qi adhoc; then
  adhoc=true
  echo 'fixture: 注: arm64 の linker が ad-hoc 署名を付けている（そのまま。Authority は無い。署名は付け直していない）' >&2
fi

# 中身を再現できるよう時刻を固定して zip にする（頂は 1 つの dir）
touch -t 202001010000 "$bin" "$work/$top"
zipname=$name-$version-$tag-$nonce.zip
(cd "$work" && zip -X -q -r "$zipname" "$top")
mv -f "$work/$zipname" "$out/$zipname"

sha=$(shasum -a 256 "$out/$zipname" | awk '{print $1}')
bytes=$(wc -c < "$out/$zipname" | tr -d ' ')
printf '{"name":"%s","version":"%s","nonce":"%s","arch":"%s","bytes":%s,"sha256":"%s","zip":"%s","linker_adhoc":%s}\n' \
  "$name" "$version" "$nonce" "$arch" "$bytes" "$sha" "$out/$zipname" "$adhoc"
