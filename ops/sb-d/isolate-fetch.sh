#!/bin/zsh
# SB-D 2: 正規の配布元から固定版を fresh な npm cache で取得し、integrity / SHA を照合する。--start を付けた時だけ、
# 既存 launchd と同じ形（npx -y <入口の固定版> --host --port [--allow-cmd] <toolset>）で loopback の隔離 port に起動し、
# initialize と tools/list だけ呼んで止める。本番の port・npx cache・launchd・/var/db/superbash-release には触れない。
# 使い方:
#   isolate-fetch.sh --entry superbash@<x.y.z> --entry-integrity <sha512-...> \
#     [--toolset <name@x.y.z | https://...tgz> (--toolset-integrity <sha512-...> | --toolset-sha256 <hex>)] \
#     [--registry <url>] [--start --port <隔離 port> [--allow-cmd <名前>] [--socket <隔離の socket>]] [--keep]
# 拒否する物: file: と手元の path、版の範囲・tag（latest 等）、本番の port、期待値の無い取得。
# 終了: 0 全部一致 / 1 不一致・起動失敗 / 2 引数不正。最後の行は result=OK|FAILED。
set -u
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
ENTRY= EINT= TOOLSET= TINT= TSHA= PORT= ALLOW= SOCK= START=0 KEEP=0 REG=https://registry.npmjs.org/
while [ $# -gt 0 ]; do
  case $1 in
    --entry) ENTRY=${2:?}; shift 2;;
    --entry-integrity) EINT=${2:?}; shift 2;;
    --toolset) TOOLSET=${2:?}; shift 2;;
    --toolset-integrity) TINT=${2:?}; shift 2;;
    --toolset-sha256) TSHA=${2:?}; shift 2;;
    --registry) REG=${2:?}; shift 2;;
    --port) PORT=${2:?}; shift 2;;
    --allow-cmd) ALLOW=${2:?}; shift 2;;
    --socket) SOCK=${2:?}; shift 2;;
    --start) START=1; shift;;
    --keep) KEEP=1; shift;;
    *) echo "引数を読めない: $1"; exit 2;;
  esac
done
EXACT='^(@[a-z0-9._-]+/)?[a-z0-9._-]+@[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
URLTGZ='^https://[A-Za-z0-9._/%+~-]+\.(tgz|tar\.gz)$'
GITSPEC='^git\+https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\.git#[0-9a-f]{40}$'
bad() { echo "$1"; echo 'result=FAILED'; exit 2; }
[[ $ENTRY =~ $EXACT ]] || bad '--entry は 名前@固定版 だけ（file:・path・範囲・tag は不可）'
[[ $EINT == sha512-* ]] || bad '--entry-integrity（sha512-...）が要る'
if [ -n "$TOOLSET" ]; then
  [[ $TOOLSET =~ $EXACT || $TOOLSET =~ $URLTGZ || $TOOLSET =~ $GITSPEC ]] || bad '--toolset は 名前@固定版・https の .tgz・git+https://github.com/<owner>/<repo>.git#<commit 40 桁> だけ（file:・path・branch・tag は不可）'
  [[ -n "$TINT$TSHA" || $TOOLSET =~ $GITSPEC ]] || bad '--toolset の期待値（--toolset-integrity か --toolset-sha256）が要る'
fi
if [ $START = 1 ]; then
  [ -n "$TOOLSET" ] || bad '--start には --toolset が要る（superbash は toolset の引数が必須）'
  [[ $PORT == <1024-65535> ]] || bad '--start には --port（1024〜65535）が要る'
  for p in 7391 17391 17392 17393 8443 8444; do [ "$PORT" = $p ] && bad "port $p は本番・既存の物。隔離 port を使う"; done
  [[ -z $ALLOW || $ALLOW =~ '^[a-z][a-z0-9-]*$' ]] || bad '--allow-cmd の形が違う'
fi

W=$(mktemp -d "${TMPDIR:-/tmp}/sbd-iso.XXXXXX") || exit 1
W=$(cd $W && pwd -P)
mkdir -p $W/cache $W/pack $W/home
PG=
stop_group() {
  [ -n "$PG" ] || return 0
  kill -TERM -- -$PG 2>/dev/null
  local i; for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- -$PG 2>/dev/null || break; sleep 1; done
  kill -KILL -- -$PG 2>/dev/null
  PG=
}
cleanup() { stop_group; if [ $KEEP = 0 ] && [[ $W == */sbd-iso.* ]]; then rm -rf $W; else echo "kept=$W"; fi; }
trap cleanup EXIT
trap 'exit 1' INT TERM
export npm_config_cache=$W/cache npm_config_registry=$REG npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
jget() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j;try{j=JSON.parse(s)}catch{console.log("");return}if(Array.isArray(j))j=j[0];for(const k of process.argv[1].split("."))j=j?.[k];console.log(j??"")})' "$1"; }
hash512() { print -r -- "sha512-$(openssl dgst -sha512 -binary "$1" | base64 | tr -d '\n')"; }
hash256() { shasum -a 256 "$1" | cut -d' ' -f1; }
cmp() { # <名前> <実測> <期待（空なら見ない）>
  [ -n "$3" ] || { echo "  $1=skip（期待値なし）"; return 0; }
  if [ "$2" = "$3" ]; then echo "  $1=pass"; else echo "  $1=fail 実測=$2 期待=$3"; return 1; fi
}

echo "date=$(date '+%Y-%m-%d %H:%M:%S %Z') host=$(hostname -s) node=$(node -v) npm=$(npm -v)"
echo "registry=$(npm config get registry) cache=fresh（$(find $W/cache -type f | wc -l | tr -d ' ') files）"
FAIL=0

check_npm() { # <label> <spec> <期待 integrity> <期待 sha256>
  local label=$1 spec=$2 meta rint f aint asha ok=0
  echo "## $label $spec"
  meta=$(npm view "$spec" --json name version dist 2>$W/view.err) || { echo "  view=fail $(grep -m2 -E 'code|404' $W/view.err | tr '\n' ' ' | cut -c1-160)"; return 1; }
  rint=$(print -r -- "$meta" | jget dist.integrity)
  echo "  registry: name=$(print -r -- "$meta" | jget name) version=$(print -r -- "$meta" | jget version) shasum=$(print -r -- "$meta" | jget dist.shasum)"
  echo "  registry: tarball=$(print -r -- "$meta" | jget dist.tarball) integrity=$rint"
  (cd $W/pack && npm pack "$spec" --json >$W/pack.json 2>$W/pack.err) || { echo "  pack=fail $(tail -2 $W/pack.err | tr '\n' ' ' | cut -c1-160)"; return 1; }
  f=$W/pack/$(jget filename < $W/pack.json)
  [ -f "$f" ] || { echo '  pack=fail 取得した file が無い'; return 1; }
  aint=$(hash512 $f); asha=$(hash256 $f)
  echo "  fetched: bytes=$(stat -f %z $f) sha256=$asha integrity=$aint"
  cmp fetched_vs_registry "$aint" "$rint" || ok=1
  cmp fetched_vs_expected_integrity "$aint" "$3" || ok=1
  cmp fetched_vs_expected_sha256 "$asha" "$4" || ok=1
  return $ok
}
check_url() { # <label> <url> <期待 integrity> <期待 sha256>
  local f=$W/pack/toolset-url.tgz ok=0
  echo "## $1 <url>（host=$(print -r -- "$2" | sed -E 's#https://([^/]+)/.*#\1#')）"
  curl -fsSL --proto '=https' --proto-redir '=https' -m 120 -o $f "$2" || { echo '  fetch=fail'; return 1; }
  echo "  fetched: bytes=$(stat -f %z $f) sha256=$(hash256 $f) integrity=$(hash512 $f)"
  local top=$(tar tzf $f 2>/dev/null | cut -d/ -f1 | sort -u | tr '\n' ' ')
  # superbash 0.4.2 は頂が package/ の tgz だけを toolset として受ける（GitHub の archive/<commit>.tar.gz は頂が <repo>-<commit>/ なので不可）
  if [ "$top" = 'package ' ]; then echo '  top_is_package=pass'; else echo "  top_is_package=fail（頂=${top:-読めない}。npm pack の形の tgz だけ受ける）"; ok=1; fi
  cmp fetched_vs_expected_integrity "$(hash512 $f)" "$3" || ok=1
  cmp fetched_vs_expected_sha256 "$(hash256 $f)" "$4" || ok=1
  return $ok
}

check_git() { # <label> <spec> <期待 integrity> <期待 sha256>。固定は commit の SHA。pack の sha は npm の版で変わり得るので、期待値が無ければ参考値
  local f ok=0
  echo "## $1 <git>（commit=${2##*#}）"
  (cd $W/pack && npm pack "$2" --json >$W/gpack.json 2>$W/gpack.err) || { echo "  pack=fail $(tail -2 $W/gpack.err | tr '\n' ' ' | cut -c1-200)"; return 1; }
  f=$W/pack/$(jget filename < $W/gpack.json)
  [ -f "$f" ] || { echo '  pack=fail 取得した file が無い'; return 1; }
  echo "  packed: name=$(jget name < $W/gpack.json) version=$(jget version < $W/gpack.json) bytes=$(stat -f %z $f) sha256=$(hash256 $f) top=$(tar tzf $f | cut -d/ -f1 | sort -u | tr '\n' ' ')"
  cmp packed_vs_expected_integrity "$(hash512 $f)" "$3" || ok=1
  cmp packed_vs_expected_sha256 "$(hash256 $f)" "$4" || ok=1
  return $ok
}

check_npm entry "$ENTRY" "$EINT" '' || FAIL=1
if [ -n "$TOOLSET" ]; then
  if [[ $TOOLSET =~ $EXACT ]]; then check_npm toolset "$TOOLSET" "$TINT" "$TSHA" || FAIL=1
  elif [[ $TOOLSET =~ $GITSPEC ]]; then check_git toolset "$TOOLSET" "$TINT" "$TSHA" || FAIL=1
  else check_url toolset "$TOOLSET" "$TINT" "$TSHA" || FAIL=1; fi
fi

if [ $START = 1 ] && [ $FAIL = 0 ]; then
  echo "## start（隔離 127.0.0.1:$PORT）"
  if [ -n "$(lsof -nP -iTCP:$PORT -sTCP:LISTEN -t 2>/dev/null)" ]; then echo "  port $PORT は使用中。起動しない"; FAIL=1
  else
    args=(-y $ENTRY --host 127.0.0.1 --port $PORT); [ -n "$ALLOW" ] && args+=(--allow-cmd $ALLOW); [ -n "$TOOLSET" ] && args+=($TOOLSET)
    echo "  argv=npx ${args[*]}"
    envs=(PATH=$PATH HOME=$W/home npm_config_cache=$W/cache npm_config_registry=$REG npm_config_update_notifier=false npm_config_prefix=$W/prefix); mkdir -p $W/prefix; [ -n "$SOCK" ] && envs+=(RELEASE_SERVICE_SOCKET=$SOCK)
    env -i $envs perl -e 'setpgrp(0,0); exec @ARGV or exit 127' npx $args >$W/out.log 2>$W/err.log </dev/null &
    PG=$!
    lp=; for i in $(seq 1 60); do lp=$(lsof -nP -iTCP:$PORT -sTCP:LISTEN -t 2>/dev/null | head -1); [ -n "$lp" ] && break; kill -0 $PG 2>/dev/null || break; sleep 2; done
    if [ -z "$lp" ]; then echo "  listen=fail（err: $(tail -3 $W/err.log | tr '\n' ' ' | cut -c1-300)）"; FAIL=1
    else
      lc=$(ps -o command= -p $lp | cut -c1-300); lg=$(ps -o pgid= -p $lp | tr -d ' ')
      echo "  listen=ok pid=$lp pgid=$lg addr=$(lsof -nP -iTCP:$PORT -sTCP:LISTEN 2>/dev/null | awk 'NR==2{print $9}')"
      [ "$lg" = "$PG" ] && echo '  own_process_group=pass' || { echo "  own_process_group=fail（$lg != $PG）"; FAIL=1; }
      [[ $lc == *${W:t}* ]] && echo '  binary_from_fresh_cache=pass' || { echo "  binary_from_fresh_cache=fail cmd=$lc"; FAIL=1; }
      find $W/cache/_npx -maxdepth 3 -name package.json -path '*/node_modules/*' 2>/dev/null | while read pj; do echo "  installed: $(jget name < $pj)@$(jget version < $pj)"; done
      node -e '
const u=process.argv[1];let sid=null,n=0;
async function rpc(m,p,note){const id=++n;const r=await fetch(u,{method:"POST",signal:AbortSignal.timeout(20000),headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream",...(sid?{"Mcp-Session-Id":sid}:{})},body:JSON.stringify({jsonrpc:"2.0",...(note?{}:{id}),method:m,...(p?{params:p}:{})})});if(r.headers.get("mcp-session-id"))sid=r.headers.get("mcp-session-id");const t=await r.text();if(note)return null;for(const l of t.split("\n")){const x=l.match(/^(?:data: )?(\{.*\})\s*$/);if(x){const j=JSON.parse(x[1]);if(j.id===id)return j}}throw new Error("応答を読めない http="+r.status)}
(async()=>{const i=await rpc("initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"sbd-isolate",version:"0"}});await rpc("notifications/initialized",null,true);const t=await rpc("tools/list");const s=JSON.stringify(t);console.log("  mcp: server="+JSON.stringify(i.result?.serverInfo)+" tools="+(t.result?.tools||[]).map(x=>x.name).join(",")+" has_release="+/release/.test(s)+" has_prepare_download="+/prepare-download/.test(s));if(!i.result||!t.result)process.exit(1)})().catch(e=>{console.log("  mcp: fail "+String(e).slice(0,160));process.exit(1)})' http://127.0.0.1:$PORT/mcp || FAIL=1
    fi
    stop_group
    sleep 1
    [ -z "$(lsof -nP -iTCP:$PORT -sTCP:LISTEN -t 2>/dev/null)" ] && echo '  stopped=pass（待受なし）' || { echo '  stopped=fail（待受が残っている）'; FAIL=1; }
  fi
fi
[ $FAIL = 0 ] && echo 'result=OK' || echo 'result=FAILED'
exit $FAIL
