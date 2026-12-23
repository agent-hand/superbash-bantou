#!/bin/sh
# 取得した署名済み成果物の実測（読み取りだけ。keychain に触れない・署名しない）。
# 使い方: verify-artifact.sh <zip | tar.gz | tgz | Mach-O | .app を含む dir> [options]
#   --expect-sha <sha256>        入力 file 自体の sha256 と照合（dir には使えない）
#   --expect-authority <名前>     Authority の行のどれかと完全一致
#   --expect-leaf-sha256 <hex>   leaf 証明書の SHA-256（: 区切り可）
#   --expect-archs <a,b>         lipo -archs と集合で一致（例 x86_64,arm64）
#   --expect-runtime <yes|no>    flags に runtime（hardened runtime）が有るか
#   --run '<args>'               起動して終了コードと先頭 1 行を採る（既定は実行しない。--run '' は引数無し）
# stdout: JSON 1 個 {tool,input,input_type,sha256,bytes,targets,overall,checks:{名:{status,detail}},facts}
#   status は pass/fail/skip。期待値の指定が無い項目は skip（実測値は facts に残す）。
# 終了コード: fail が 1 つでもあれば 1、引数不正・入力無しは 2。
set -u
LC_ALL=C; export LC_ALL

usage() {
  sed -n '2,14p' "$0" >&2
  exit 2
}

input=''; expect_sha=''; expect_auth=''; expect_leaf=''; expect_archs=''; expect_runtime=''; run_set=0; run_args=''
while [ $# -gt 0 ]; do
  case "$1" in
    --expect-sha) [ $# -ge 2 ] || usage; expect_sha=$2; shift 2 ;;
    --expect-authority) [ $# -ge 2 ] || usage; expect_auth=$2; shift 2 ;;
    --expect-leaf-sha256) [ $# -ge 2 ] || usage; expect_leaf=$2; shift 2 ;;
    --expect-archs) [ $# -ge 2 ] || usage; expect_archs=$2; shift 2 ;;
    --expect-runtime) [ $# -ge 2 ] || usage; expect_runtime=$2; shift 2 ;;
    --run) [ $# -ge 2 ] || usage; run_set=1; run_args=$2; shift 2 ;;
    -h|--help) usage ;;
    --*) echo "未知の引数: $1" >&2; usage ;;
    *) [ -z "$input" ] || usage; input=$1; shift ;;
  esac
done
[ -n "$input" ] && [ -e "$input" ] || { echo "入力が無い: ${input:-}" >&2; exit 2; }
case "$expect_runtime" in ''|yes|no|1|0|true|false) ;; *) echo '--expect-runtime は yes か no' >&2; exit 2 ;; esac

base=${SBD_TMP:-${TMPDIR:-/tmp}}
work=$(mktemp -d "${base%/}/sbd-verify.XXXXXX") || exit 2
[ -n "$work" ] && trap 'rm -rf "$work"' EXIT
rec=$work/rec.tsv
: > "$rec"
prefix=''

clean() { printf '%s' "$1" | tr '\t\n\r' '   ' | cut -c1-300; }
chk() { printf 'C\t%s\t%s\t%s\n' "$1" "$2" "$(clean "$prefix$3")" >> "$rec"; }
fact() { [ -n "$2" ] && printf 'F\t%s\t%s\n' "$1" "$(clean "$prefix$2")" >> "$rec"; return 0; }
lower() { printf '%s' "$1" | tr 'A-F' 'a-f' | tr -d ': '; }
normset() { printf '%s' "$1" | tr ', ' '\n\n' | sed '/^$/d' | sort | tr '\n' ' '; }

# ---- 入力の展開 ----
in_type=''; root=''; targets=$work/targets; : > "$targets"
in_sha=''; in_bytes=''
if [ -d "$input" ]; then
  in_type=dir; root=$input
else
  in_sha=$(shasum -a 256 "$input" | awk '{print $1}')
  in_bytes=$(wc -c < "$input" | tr -d ' ')
  case "$input" in
    *.zip)
      in_type=zip; root=$work/x; mkdir "$root"
      ditto -x -k "$input" "$root" 2> "$work/ex.err" || { chk extract fail "zip を展開できない: $(cat "$work/ex.err")"; root=''; } ;;
    *.tar.gz|*.tgz)
      in_type=tar.gz; root=$work/x; mkdir "$root"
      tar -xzf "$input" -C "$root" 2> "$work/ex.err" || { chk extract fail "tar.gz を展開できない: $(cat "$work/ex.err")"; root=''; } ;;
    *)
      if file -b "$input" | grep -q 'Mach-O'; then in_type=macho; printf '%s\n' "$input" > "$targets"
      else in_type=other; chk extract fail 'zip / tar.gz / Mach-O / dir のどれでもない'; fi ;;
  esac
fi
if [ -n "$root" ]; then
  find "$root" -maxdepth 4 -name '*.app' -type d -prune > "$targets" 2>/dev/null
  if [ ! -s "$targets" ]; then
    find "$root" -type f 2>/dev/null | while IFS= read -r f; do
      file -b "$f" | grep -q 'Mach-O' && printf '%s\n' "$f"
    done > "$targets"
  fi
fi
ntargets=$(wc -l < "$targets" | tr -d ' ')
if [ "$in_type" != other ] && { [ -n "$root" ] || [ "$in_type" = macho ]; } && [ "$ntargets" = 0 ]; then chk targets fail '検証対象（.app か Mach-O）が無い'; fi
fact input_sha256 "$in_sha"
fact target_count "$ntargets"

# ---- sha256 ----
if [ -n "$expect_sha" ]; then
  want=$(lower "$expect_sha")
  if [ -z "$in_sha" ]; then chk sha256 fail 'dir には sha256 が無い（file を渡す）'
  elif [ "$in_sha" = "$want" ]; then chk sha256 pass "一致 $in_sha"
  else chk sha256 fail "不一致 実測=$in_sha"; fi
else chk sha256 skip '期待値の指定なし'; fi

exe_of() { # $1=target（.app なら主実行 file）
  case "$1" in
    *.app)
      e=$(plutil -extract CFBundleExecutable raw -o - "$1/Contents/Info.plist" 2>/dev/null)
      [ -n "$e" ] && [ -f "$1/Contents/MacOS/$e" ] || e=$(ls "$1/Contents/MacOS" 2>/dev/null | head -1)
      [ -n "$e" ] && printf '%s\n' "$1/Contents/MacOS/$e" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

n=0
verify_one() {
  t=$1; n=$((n + 1)); label=$(basename "$t")
  if [ "$ntargets" -gt 1 ]; then prefix="$label: "; else prefix=''; fi
  deep=''; case "$t" in *.app) deep='--deep' ;; esac
  out=$(codesign --verify --strict $deep "$t" 2>&1); rc=$?
  if [ $rc -eq 0 ]; then chk codesign_verify pass "${deep:+deep }strict 合格"; else chk codesign_verify fail "$out"; fi

  info=$(codesign -dvvv "$t" 2>&1)
  auth=$(printf '%s\n' "$info" | sed -n 's/^Authority=//p')
  flags=$(printf '%s\n' "$info" | sed -n 's/^CodeDirectory .*flags=\(0x[0-9a-fA-F]*\)(\([^)]*\)).*/\1(\2)/p' | head -1)
  team=$(printf '%s\n' "$info" | sed -n 's/^TeamIdentifier=//p' | head -1)
  ident=$(printf '%s\n' "$info" | sed -n 's/^Identifier=//p' | head -1)
  sigk=$(printf '%s\n' "$info" | sed -n 's/^Signature=//p' | head -1)
  fact authority "$(printf '%s\n' "$auth" | head -1)"
  fact authority_chain "$(printf '%s\n' "$auth" | tr '\n' '>' | sed 's/>$//')"
  fact flags "$flags"
  fact team_identifier "$team"
  fact identifier "$ident"
  fact signature "$sigk"

  if [ -n "$expect_auth" ]; then
    if printf '%s\n' "$auth" | grep -Fxq -- "$expect_auth"; then chk authority pass "$expect_auth"
    elif [ -z "$auth" ]; then chk authority fail 'Authority 無し（未署名か ad-hoc）'
    else chk authority fail "期待と違う: $(printf '%s\n' "$auth" | head -1)"; fi
  else chk authority skip '期待値の指定なし'; fi

  has_rt=0; case "$flags" in *runtime*) has_rt=1 ;; esac
  case "$expect_runtime" in
    '') chk runtime skip '期待値の指定なし' ;;
    yes|1|true) if [ $has_rt = 1 ]; then chk runtime pass "flags=$flags"; else chk runtime fail "runtime 無し flags=${flags:-なし}"; fi ;;
    no|0|false) if [ $has_rt = 0 ]; then chk runtime pass "flags=${flags:-なし}"; else chk runtime fail "runtime が有る flags=$flags"; fi ;;
  esac

  leaf=''; cdir=$work/cert.$n; mkdir "$cdir"
  codesign -d --extract-certificates="$cdir/cert" "$t" > /dev/null 2>&1
  if [ -s "$cdir/cert0" ]; then
    leaf=$(openssl x509 -inform der -in "$cdir/cert0" -noout -fingerprint -sha256 2>/dev/null | sed 's/.*=//; s/://g' | tr 'a-f' 'A-F')
  fi
  fact leaf_sha256 "$leaf"
  if [ -n "$expect_leaf" ]; then
    want=$(printf '%s' "$expect_leaf" | tr -d ': ' | tr 'a-f' 'A-F')
    if [ -z "$leaf" ]; then chk leaf_sha256 fail 'leaf 証明書を取り出せない（未署名か ad-hoc）'
    elif [ "$leaf" = "$want" ]; then chk leaf_sha256 pass "一致 $leaf"
    else chk leaf_sha256 fail "不一致 実測=$leaf"; fi
  else chk leaf_sha256 skip '期待値の指定なし'; fi

  exe=$(exe_of "$t")
  archs=''
  [ -n "$exe" ] && archs=$(lipo -archs "$exe" 2>/dev/null)
  fact archs "$archs"
  if [ -n "$expect_archs" ]; then
    if [ -z "$archs" ]; then chk archs fail 'lipo -archs を取れない'
    elif [ "$(normset "$archs")" = "$(normset "$expect_archs")" ]; then chk archs pass "$archs"
    else chk archs fail "実測=$archs 期待=$expect_archs"; fi
  else chk archs skip '期待値の指定なし'; fi

  if [ $run_set = 1 ]; then
    if [ -z "$exe" ]; then chk run fail '実行 file を決められない'
    else
      set -f
      perl -e 'alarm 20; exec @ARGV' -- "$exe" $run_args > "$work/run.out" 2>&1 < /dev/null; rrc=$?
      set +f
      first=$(head -1 "$work/run.out")
      fact run_exit_code "$rrc"
      fact run_first_line "$first"
      if [ $rrc -eq 0 ]; then chk run pass "rc=0 先頭行=$first"; else chk run fail "rc=$rrc 先頭行=$first"; fi
    fi
  else chk run skip '--run 未指定（既定は実行しない）'; fi
}

while IFS= read -r t; do
  [ -n "$t" ] && verify_one "$t"
done < "$targets"

# ---- JSON 1 個にまとめる ----
node - "$rec" "$(basename "$input")" "$in_type" "$in_sha" "$in_bytes" <<'EOF'
const fs = require('fs');
const [recFile, input, inType, sha, bytes] = process.argv.slice(-5);
const order = ['extract', 'targets', 'sha256', 'codesign_verify', 'authority', 'runtime', 'leaf_sha256', 'archs', 'run'];
const rank = { fail: 3, pass: 2, skip: 1 };
const checks = {};
const facts = {};
for (const line of fs.readFileSync(recFile, 'utf8').split('\n').filter(Boolean)) {
  const p = line.split('\t');
  if (p[0] === 'C') {
    const [, name, status, detail = ''] = p;
    const c = checks[name] || { status: 'skip', details: [] };
    if (rank[status] > rank[c.status] || !c.details.length) c.status = rank[status] > rank[c.status] ? status : c.status;
    if (detail && !c.details.includes(detail)) c.details.push(detail);
    checks[name] = c;
  } else if (p[0] === 'F') {
    const [, k, v = ''] = p;
    (facts[k] = facts[k] || []);
    if (!facts[k].includes(v)) facts[k].push(v);
  }
}
const outChecks = {};
for (const name of ['sha256', 'codesign_verify', 'authority', 'runtime', 'leaf_sha256', 'archs', 'run']) {
  if (!checks[name]) checks[name] = { status: 'skip', details: ['未実施（対象を検証できなかった）'] };
}
for (const name of [...order, ...Object.keys(checks)]) {
  if (!checks[name] || outChecks[name]) continue;
  outChecks[name] = { status: checks[name].status, detail: checks[name].details.join(' | ') };
}
const st = Object.values(outChecks).map((c) => c.status);
const overall = st.includes('fail') ? 'fail' : st.includes('pass') ? 'pass' : 'skip';
const outFacts = {};
for (const [k, v] of Object.entries(facts)) outFacts[k] = v.join(' | ');
console.log(JSON.stringify({ tool: 'verify-artifact', input, input_type: inType, sha256: sha || null, bytes: bytes ? Number(bytes) : null, overall, checks: outChecks, facts: outFacts }));
process.exit(overall === 'fail' ? 1 : 0);
EOF
