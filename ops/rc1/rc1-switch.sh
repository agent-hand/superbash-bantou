#!/bin/zsh
# 署名 service を、常駐（KeepAlive）から launchd の socket activation による必要時起動へ切り替える・戻す（署名 host の上で実行。macOS）。
# 実環境の値（path・label・port・user・repo の URL）は rc1.env から読む（rc1-env.zsh。雛形は rc1.env.example）。rc1.env は repo に入れない。
# plan / status / render は対象を変えない。apply / rollback は対象の job を止めて起動し直す。
# 使い方:
#   rc1-switch.sh render --commit <40 桁> --idle <秒> --config <設定> --service-plist <plist> --entry-plist <plist> --out <dir>   手元の確認用
#   rc1-switch.sh plan   --commit <40 桁> --idle <秒> [--snapshot <控えの dir>]       読み取りだけ。新しい plist の案と差分を stage に作る
#   rc1-switch.sh apply  --commit <40 桁> --idle <秒> --snapshot <控えの dir> --tgz <固定版の tgz> --tar-sha256 <64 桁> --content-sha256 <64 桁>
#   rc1-switch.sh rollback [--force] | status
# 変える物: etc/config.json（activation を足すだけ）、service の plist（Sockets・ProgramArguments・環境変数は RELEASE_SERVICE_CONFIG だけ・RunAtLoad と KeepAlive を外す）、
#           入口の plist（toolset の指定を file: の旧 tgz から commit の完全な ID へ。host・port・socket は同じ）、run/ の ACL（足りない行だけ足し、足した行を記録）。
# 足す物: $ROOT/rc1/（root の持ち物: 展開した package、起動元 release-activate、node の写し）。既存の pkg/・台帳・鍵・TLS・受け渡し口の設定・入口の URL と port は変えない。
# 控え: etc/config.json.pre-rc1、etc/service.plist.pre-rc1、etc/entry.plist.pre-rc1、etc/run-acl.pre-rc1、etc/run-acl-added.pre-rc1。rollback はそこから写して戻す（控えは消さず別名へ退ける）。
# 照合: tgz は gzip を解いた tar の SHA-256 と、展開後の中身の照合値で比べる（tgz の SHA-256 は node・npm の版で変わる）。
# 隔離での試験: RC1_ISO=1 の時は、iso-old.sh が立てた写し（root と label に RC1_ISO_SUFFIX、loopback の別 port）だけを対象にする。
# 試験用: RC1_NOSUDO=1（render だけ）。
set -u
RC1_DIR=${0:A:h}
. $RC1_DIR/rc1-env.zsh || exit 2
if [ -n "${RC1_ISO:-}" ]; then
  [ "$RC1_ISO" = 1 ] || { echo 'usage error: RC1_ISO は 1 だけ' >&2; exit 2; }
  rc1_env_iso
  ROOT=$RC1_ROOT$RC1_ISO_SUFFIX; LSFX=$RC1_ISO_SUFFIX; PLDIR=$ROOT/plists; EPORT=$RC1_ISO_ENTRY_PORT; UPORT=$RC1_ISO_UPLOAD_PORT; STAGE=$RC1_STAGE/switch-iso
else
  ROOT=$RC1_ROOT; LSFX=''; PLDIR=$RC1_PLIST_DIR; EPORT=$RC1_ENTRY_PORT; UPORT=$RC1_UPLOAD_PORT; STAGE=$RC1_STAGE/switch
fi
NEW=$ROOT/rc1
SVC=$RC1_LABEL_SVC$LSFX
ENT=$RC1_LABEL_ENT$LSFX
SVCPL=$PLDIR/$SVC.plist
ENTPL=$PLDIR/$ENT.plist
U=$RC1_SVC_USER
EU=$RC1_ENTRY_USER
EPRIN=$RC1_ENTRY_PRINCIPAL
NODE=$RC1_NODE
REPO=$RC1_REPO
VERSION=$RC1_VERSION
OLDSPEC=file:$ROOT/pkg/$RC1_OLD_TGZ
SFX=pre-rc1
CFG=$ROOT/etc/config.json
MCP=http://127.0.0.1:$EPORT/mcp
MARK=prepare-download
ACL1="user:$EU allow list,search"
# ls -led が dir に出す表記で持つ（read,write と書くと既に在る行と照合できず、rollback で元から在った行を外してしまう）
ACL2="user:$EU allow list,add_file,file_inherit,only_inherit"
if [ -n "${RC1_NOSUDO:-}" ]; then S=(); else S=(sudo -n); fi

bad() { echo "usage error: $1" >&2; exit 2; }
CMD=${1:-}; [ $# -gt 0 ] && shift
COMMIT=''; IDLE=''; SNAP=''; TGZ=''; TARSHA=''; CONTENT=''; FORCE=0; OUT=''; A_CFG=''; A_SVP=''; A_ENP=''
while [ $# -gt 0 ]; do
  case $1 in
    --commit) COMMIT=${2:-}; shift 2 ;;
    --idle) IDLE=${2:-}; shift 2 ;;
    --snapshot) SNAP=${2:-}; shift 2 ;;
    --tgz) TGZ=${2:-}; shift 2 ;;
    --tar-sha256) TARSHA=${2:-}; shift 2 ;;
    --content-sha256) CONTENT=${2:-}; shift 2 ;;
    --config) A_CFG=${2:-}; shift 2 ;;
    --service-plist) A_SVP=${2:-}; shift 2 ;;
    --entry-plist) A_ENP=${2:-}; shift 2 ;;
    --out) OUT=${2:-}; shift 2 ;;
    --force) FORCE=1; shift ;;
    *) bad "知らない引数 $1" ;;
  esac
done
need_commit() { [[ $COMMIT =~ '^[0-9a-f]{40}$' ]] || bad '--commit は commit の完全な ID（40 桁）'; [[ $IDLE =~ '^[1-9][0-9]{0,4}$' ]] || bad '--idle は正の整数（秒）'; }
no_test_env() { [ -z "${RC1_NOSUDO:-}" ] || { echo 'RC1_NOSUDO が設定されている。何もしない'; return 1; }; }

jobpid() { $S launchctl print system/$1 2>/dev/null | awk '$1=="pid" && $2=="=" && !f{print $3; f=1}'; }
loaded() { $S launchctl print system/$1 >/dev/null 2>&1; }
listening() { $S lsof -nP -iTCP:$1 -sTCP:LISTEN 2>/dev/null | grep -c LISTEN; }
established() { $S lsof -nP -iTCP:$EPORT -iTCP:$UPORT 2>/dev/null | grep -c ESTABLISHED; }
unfinished() { # worker が停止中は -shm が無く -readonly で開けない。書き手が居らず -wal が空か無い時だけ immutable で読む
  local d=$ROOT/data/ledger.sqlite r q="select count(*) from jobs where state not in ('succeeded','failed') or (state='failed' and error_code='interrupted')"
  r=$(cd / && $S -u $U /usr/bin/sqlite3 -readonly $d "$q" 2>/dev/null)
  if [ -z "$r" ] && [ -z "$(jobpid $SVC)" ] && ! $S test -s $d-wal; then r=$(cd / && $S -u $U /usr/bin/sqlite3 -readonly "file:$d?immutable=1" "$q" 2>/dev/null); fi
  print -r -- "$r"
}
conn_as() { # <user> <socket>: connect_ok か errno の名前
  (cd / && $S -u $1 $NODE -e 'const s=require("net").createConnection(process.argv[1]);const t=setTimeout(()=>{console.log("timeout");process.exit(0)},5000);s.on("connect",()=>{clearTimeout(t);console.log("connect_ok");s.destroy()});s.on("error",(e)=>{clearTimeout(t);console.log(e.code)})' $2 2>&1 | tail -1)
}
acl_lines() { $S ls -led $ROOT/run | tail -n +2 | sed -E 's/^ *[0-9]+: //'; }
sha16() { $S shasum -a 256 $1 2>/dev/null | cut -c1-16; }
wait_gone() { local i; for i in $(seq 1 30); do loaded $1 || return 0; sleep 1; done; return 1; }
copy_atomic() { # <src> <dst>: 別名へ書き切り、比べてから rename
  $S rm -f $2.tmp || return 1
  $S cp -p $1 $2.tmp && $S cmp -s $1 $2.tmp && $S mv $2.tmp $2 && return 0
  $S rm -f $2.tmp; return 1
}
tools_count() {
  local h sid
  h=$(curl -s -m 10 -D - -o /dev/null -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"rc1-switch","version":"0"}}}' $MCP)
  sid=$(print -r -- "$h" | tr -d '\r' | awk 'tolower($1)=="mcp-session-id:"{print $2; exit}')
  [ -n "$sid" ] || return 1
  curl -s -m 10 -o /dev/null -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Mcp-Session-Id: $sid" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}' $MCP
  curl -s -m 15 -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Mcp-Session-Id: $sid" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' $MCP | grep -o -- "$1" | wc -l | tr -d ' '
}

render() { # <設定> <新しい設定の出力。- なら書かない> <service の plist> <入口の plist> <out>
  local cfg=$1 cfgout=$2 svp=$3 enp=$4 out=$5
  mkdir -p $out || return 1
  cat > $out/rc1-render.cjs <<'EOF'
const fs = require('fs');
const [cfgSrc, cfgOut, svcJson, entJson, newRoot, commit, idle, repo, oldSpec, eprin, svcLabel, entLabel] = process.argv.slice(2);
const c = JSON.parse(fs.readFileSync(cfgSrc, 'utf8'));
if (!Array.isArray(c.sockets) || c.sockets.length === 0) throw new Error('sockets が無い');
if (c.activation) throw new Error('設定に activation が既にある（適用済みか、想定と違う）');
const socks = []; const lines = []; let esock = '';
c.sockets.forEach((s, i) => {
  const mode = Number.parseInt(String(s.mode === undefined ? '600' : s.mode), 8);
  if (typeof s.path !== 'string' || !s.path.startsWith('/') || /[<>&\s]/.test(s.path) || !(mode >= 0 && mode <= 0o777) || !/^[A-Za-z0-9._-]+$/.test(String(s.principal ?? ''))) throw new Error('sockets[' + i + '] の形');
  socks.push({ SockPathName: s.path, SockPathMode: mode });
  lines.push([s.principal, s.path, mode.toString(8)]);
  if (s.principal === eprin) esock = s.path;
});
if (!esock) throw new Error('入口の主体 ' + eprin + ' の socket が無い');
// 設定で変えるのは activation を足す事だけ
c.activation = { mode: 'launchd', idleGraceSeconds: Number(idle) };
if (cfgOut !== '-') fs.writeFileSync(cfgOut, JSON.stringify(c, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const sv = JSON.parse(fs.readFileSync(svcJson, 'utf8'));
if (sv.Label !== svcLabel) throw new Error('service の plist の Label が違う');
if (sv.Sockets) throw new Error('service の plist に Sockets が既にある（適用済みか、想定と違う）');
const cfgEnv = (sv.EnvironmentVariables || {}).RELEASE_SERVICE_CONFIG;
if (typeof cfgEnv !== 'string' || !cfgEnv.startsWith('/')) throw new Error('service の plist に RELEASE_SERVICE_CONFIG が無い');
const svcRemoved = ['RunAtLoad', 'KeepAlive'].filter((k) => k in sv);
const envDropped = Object.keys(sv.EnvironmentVariables).filter((k) => k !== 'RELEASE_SERVICE_CONFIG');
delete sv.RunAtLoad; delete sv.KeepAlive;
sv.EnvironmentVariables = { RELEASE_SERVICE_CONFIG: cfgEnv };
sv.ProgramArguments = [newRoot + '/bin/release-activate', newRoot + '/node/bin/node', newRoot + '/pkg/package/service/dist/release-service.mjs'];
sv.Sockets = { release: socks };
const en = JSON.parse(fs.readFileSync(entJson, 'utf8'));
if (en.Label !== entLabel) throw new Error('入口の plist の Label が違う');
const a = en.ProgramArguments;
if (!Array.isArray(a) || a[a.length - 1] !== oldSpec) throw new Error('入口の plist の toolset の指定が想定（旧 toolset の file: の指定）と違う');
if ((en.EnvironmentVariables || {}).RELEASE_SERVICE_SOCKET !== esock) throw new Error('入口の plist の socket が設定の ' + eprin + ' と違う');
a[a.length - 1] = repo + '#' + commit;
console.log(JSON.stringify({ svc: sv, ent: en, sockets: lines, esock, svcRemoved, envDropped, cfgEnv }));
EOF
  plutil -convert json -o $out/svc.cur.json $svp && plutil -convert json -o $out/ent.cur.json $enp || { echo 'plist を読めない'; return 1; }
  $S $NODE $out/rc1-render.cjs $cfg $cfgout $out/svc.cur.json $out/ent.cur.json $NEW $COMMIT $IDLE $REPO $OLDSPEC $EPRIN $SVC $ENT > $out/render.json || { echo 'render が失敗'; return 1; }
  $NODE -e 'const fs=require("fs");const o=process.argv[1];const r=JSON.parse(fs.readFileSync(o+"/render.json","utf8"));fs.writeFileSync(o+"/svc.new.json",JSON.stringify(r.svc));fs.writeFileSync(o+"/ent.new.json",JSON.stringify(r.ent));fs.writeFileSync(o+"/sockets.txt",r.sockets.map(s=>s.join(" ")).join("\n")+"\n");console.log("sockets="+r.sockets.map(s=>s[0]+":"+s[1].split("/").pop()+":"+s[2]).join(",")+" entry_socket="+r.esock.split("/").pop()+" svc_removed="+r.svcRemoved.join(",")+" env_dropped="+r.envDropped.join(",")+" config_env="+r.cfgEnv)' $out || return 1
  plutil -convert xml1 -o $out/$SVC.plist $out/svc.new.json && plutil -convert xml1 -o $out/$ENT.plist $out/ent.new.json || { echo 'plist を作れない'; return 1; }
  plutil -lint $out/$SVC.plist >/dev/null && plutil -lint $out/$ENT.plist >/dev/null || { echo 'plist が不正'; return 1; }
  plutil -convert xml1 -o $out/svc.cur.xml $svp; plutil -convert xml1 -o $out/ent.cur.xml $enp
  diff $out/svc.cur.xml $out/$SVC.plist > $out/svc.diff; diff $out/ent.cur.xml $out/$ENT.plist > $out/ent.diff
  echo "render_ok svc_diff_lines=$(grep -c '^[<>]' $out/svc.diff) ent_diff_lines=$(grep -c '^[<>]' $out/ent.diff) idle=$IDLE commit=$COMMIT"
}

status() {
  local l
  for l in $SVC $ENT; do echo "job $l loaded=$(loaded $l && echo yes || echo no) pid=$(jobpid $l) runs=$($S launchctl print system/$l 2>/dev/null | awk '$1=="runs" && !f{print $3; f=1}')"; done
  echo "plist: svc=$(sha16 $SVCPL) ent=$(sha16 $ENTPL) svc_has_sockets=$(/usr/libexec/PlistBuddy -c 'Print :Sockets' $SVCPL >/dev/null 2>&1 && echo yes || echo no)"
  echo "config: sha16=$(sha16 $CFG) activation=$($S grep -c '"activation"' $CFG 2>/dev/null) ledger_bytes=$($S stat -f %z $ROOT/data/ledger.sqlite 2>/dev/null)"
  echo "listen: entry_$EPORT=$(listening $EPORT) upload_$UPORT=$(listening $UPORT) established=$(established) unfinished=$(unfinished)"
  echo "rc1_dir=$($S test -d $NEW && echo yes || echo no) backups=$($S sh -c "ls $ROOT/etc 2>/dev/null | grep -c '\\.$SFX\$'")"
  echo '--- run/'; $S ls -led $ROOT/run | cut -c1-140; $S ls -la $ROOT/run 2>/dev/null | tail -n +2 | cut -c1-120
}

preflight() { # 読み取りだけ。1 つでも合わなければ 1
  local bad=0 f un est
  echo "host=$(hostname -s) node=$($NODE -v) at=$(date '+%Y-%m-%d %H:%M:%S')"
  $S true 2>/dev/null || { echo 'sudo -n が通らない'; return 1; }
  loaded $SVC && loaded $ENT || { echo 'service か入口の job が load されていない'; bad=1; }
  [ -n "$(jobpid $SVC)" ] && [ -n "$(jobpid $ENT)" ] || { echo 'service か入口が動いていない（既に必要時起動の形か、止まっている）'; bad=1; }
  un=$(unfinished); [ "$un" = 0 ] || { echo "終わっていない job がある、または台帳が読めない（${un:-読めない}）"; bad=1; }
  est=$(established); [ "$est" = 0 ] || { echo "$EPORT・$UPORT に確立済みの接続がある（$est 本）"; bad=1; }
  $S test -e $NEW && { echo "$NEW が既にある"; bad=1; }
  for f in $CFG.$SFX $ROOT/etc/service.plist.$SFX $ROOT/etc/entry.plist.$SFX $ROOT/etc/run-acl.$SFX $ROOT/etc/run-acl-added.$SFX $CFG.rc1-new; do $S test -e $f && { echo "控えか作りかけが既にある: ${f:t}"; bad=1; }; done
  $S test -f ${OLDSPEC#file:} || { echo '旧 toolset の tgz が無い（rollback の材料）'; bad=1; }
  if [ -n "$SNAP" ]; then
    $S cmp -s $SNAP/config.json $CFG && $S cmp -s $SNAP/service.plist $SVCPL && $S cmp -s $SNAP/entry.plist $ENTPL && echo 'snapshot=same' || { echo 'snapshot の控えが今の本番と違う（取り直す）'; bad=1; }
  else echo 'snapshot=未指定（apply には要る）'; fi
  echo "acl_list_search=$(acl_lines | grep -c -F "$ACL1") acl_inherit=$(acl_lines | grep -c -F "$ACL2") acl_lines=$(acl_lines | wc -l | tr -d ' ')"
  echo "preflight_bad=$bad unfinished=$un established=$est"
  return $bad
}

plan() {
  need_commit; no_test_env || return 1
  local rc=0
  preflight || rc=1
  rm -rf $STAGE/render; render $CFG - $SVCPL $ENTPL $STAGE/render || return 1
  echo '--- service の plist の差分'; cut -c1-200 $STAGE/render/svc.diff
  echo '--- 入口の plist の差分'; sed -E 's/[0-9a-f]{40}/<commit>/g' $STAGE/render/ent.diff | cut -c1-200
  echo '--- 本番は変えていない'; status
  return $rc
}

stage_new() { # $NEW の下に足すだけ
  local real=${NODE:A} lib got
  $S mkdir -p $NEW/pkg $NEW/bin $NEW/node/bin $NEW/node/lib || return 1
  $S tar xzf $TGZ -C $NEW/pkg || return 1
  $S chown -R root:wheel $NEW && $S chmod -R go+rX,go-w $NEW || return 1
  got=$(cd $NEW/pkg/package && find . -type f | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256 | cut -d' ' -f1)
  [ "$got" = "$CONTENT" ] || { echo "展開後の中身の照合値が違う（${got[1,16]}）"; return 1; }
  [ "$($NODE -p 'require(process.argv[1]).version' $NEW/pkg/package/package.json)" = "$VERSION" ] || { echo "package の版が $VERSION でない"; return 1; }
  test -f $NEW/pkg/package/service/dist/release-service.mjs && test -f $NEW/pkg/package/service/activation/release-activate.c || { echo 'worker の entry か起動元の source が無い'; return 1; }
  mkdir -p $STAGE && rm -f $STAGE/release-activate
  cc -O2 -Wall -Wextra -o $STAGE/release-activate $NEW/pkg/package/service/activation/release-activate.c || { echo '起動元を build できない'; return 1; }
  $S install -o root -g wheel -m 755 $STAGE/release-activate $NEW/bin/release-activate || return 1
  $S install -o root -g wheel -m 755 $real $NEW/node/bin/node || return 1
  for lib in ${real:h:h}/lib/libnode.*.dylib(N); do $S install -o root -g wheel -m 644 $lib $NEW/node/lib/${lib:t} || return 1; done
  (cd / && $S -u $U $NEW/node/bin/node -e 0) || { echo '写した node が worker の user で動かない'; return 1; }
  echo "stage_new_ok content=${got[1,16]} activate_src_sha16=$(sha16 $NEW/pkg/package/service/activation/release-activate.c) activate_bin_sha16=$(sha16 $NEW/bin/release-activate) node=$(cd / && $S -u $U $NEW/node/bin/node -v)"
}

MADE=()
abort_pre() { # 本番の job・設定・plist に触れる前の失敗。作った控えを外し、足した dir は別名へ退ける（消さない）
  local ts=$(date +%Y%m%d%H%M%S)
  [ ${#MADE} -gt 0 ] && $S rm -f $MADE
  $S rm -f $CFG.rc1-new
  $S test -e $NEW && $S mv $NEW $NEW.failed-$ts
  echo "切替の前に中止した。本番の job・設定・plist は変えていない（足した dir は rc1.failed-$ts）"
}

rollback() {
  no_test_env || return 1
  local f un ts bad=0 aclbad=0 line i ok p
  for f in $CFG.$SFX $ROOT/etc/service.plist.$SFX $ROOT/etc/entry.plist.$SFX; do $S test -f $f || { echo "控えが無い（未適用か、戻し済み）: ${f:t}。何も変えていない"; return 1; }; done
  un=$(unfinished)
  if [ $FORCE != 1 ] && [ "$un" != 0 ]; then echo "終わっていない job がある、または台帳が読めない（${un:-読めない}）。何も変えていない。承知の上で戻す時は --force"; return 1; fi
  for f in $ENT $SVC; do if loaded $f; then $S launchctl bootout system/$f; echo "bootout $f rc=$?"; fi; wait_gone $f || { echo "job $f が外れない"; return 1; }; done
  # launchd が作った socket を外す（旧 service が自分で作り直す）
  for p in $($S $NODE -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sockets.forEach(s=>console.log(s.path))' $CFG.$SFX); do [[ $p == $ROOT/run/* ]] && $S rm -f $p; done
  copy_atomic $CFG.$SFX $CFG || { echo '設定を戻せない'; return 1; }
  $S install -o root -g wheel -m 644 $ROOT/etc/service.plist.$SFX $SVCPL && $S install -o root -g wheel -m 644 $ROOT/etc/entry.plist.$SFX $ENTPL || { echo 'plist を戻せない'; return 1; }
  if $S test -f $ROOT/etc/run-acl-added.$SFX; then
    $S cat $ROOT/etc/run-acl-added.$SFX | while read -r line; do [ -n "$line" ] && { $S chmod -a "$line" $ROOT/run || aclbad=1; }; done
  fi
  if $S test -f $ROOT/etc/run-acl.$SFX; then [ "$(acl_lines | sort)" = "$($S cat $ROOT/etc/run-acl.$SFX | sort)" ] || aclbad=1; else aclbad=1; fi
  echo "acl_restore bad=$aclbad"
  $S launchctl bootstrap system $SVCPL || { echo 'service の bootstrap が失敗'; return 1; }
  ok=0; for i in $(seq 1 20); do sleep 2; [ -n "$(jobpid $SVC)" ] && [ "$(listening $UPORT)" != 0 ] && { ok=1; break; }; done
  [ $ok = 1 ] || { echo 'service の起動を確認できない'; $S tail -n 3 $ROOT/log/service.err.log | cut -c1-240; return 1; }
  $S launchctl bootstrap system $ENTPL || { echo '入口の bootstrap が失敗'; return 1; }
  ok=0; for i in $(seq 1 120); do sleep 2; [ "$(listening $EPORT)" != 0 ] && { ok=1; break; }; done
  [ $ok = 1 ] || { echo '入口の起動を確認できない'; return 1; }
  p=$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:RELEASE_SERVICE_SOCKET' $ENTPL)
  [ "$(conn_as $EU $p)" = connect_ok ] || { echo "入口の user が ${p:t} へ届かない"; return 1; }
  i=''; for ok in 1 2 3 4 5; do i=$(tools_count $MARK) && [ -n "$i" ] && break; sleep 2; done
  [ -n "$i" ] || { echo '入口の tools/list を取れない'; return 1; }
  echo "rollback_checks svc_pid=$(jobpid $SVC) ent_pid=$(jobpid $ENT) mark_in_list=$i"
  [ $aclbad = 0 ] || { echo 'run/ の ACL が適用前の記録と一致しない。控えは残した。ls -led で確かめる'; return 4; }
  ts=$(date +%Y%m%d%H%M%S)
  for f in $CFG.$SFX $ROOT/etc/service.plist.$SFX $ROOT/etc/entry.plist.$SFX $ROOT/etc/run-acl.$SFX $ROOT/etc/run-acl-added.$SFX; do if $S test -f $f; then $S mv $f $f.restored-$ts || bad=1; fi; done
  if $S test -e $NEW; then $S mv $NEW $NEW.rolledback-$ts || bad=1; fi
  [ $bad = 0 ] || { echo '戻して起動は確かめたが、控えの退避が失敗した。次の apply の前に etc/ を確かめる'; return 4; }
  echo '戻した'; status
}

apply() {
  need_commit; no_test_env || return 1
  [[ $TARSHA =~ '^[0-9a-f]{64}$' ]] || bad '--tar-sha256 は 64 桁'
  [[ $CONTENT =~ '^[0-9a-f]{64}$' ]] || bad '--content-sha256 は 64 桁'
  [ -f "$TGZ" ] || bad '--tgz が無い'
  [ -n "$SNAP" ] || bad '--snapshot が要る（snapshot.sh verify に通った控え）'
  [ "$(gunzip -c $TGZ | shasum -a 256 | cut -d' ' -f1)" = "$TARSHA" ] || { echo 'tgz の tar の SHA-256 が期待と違う。何もしない'; return 1; }
  preflight || { echo '事前の確認が通らない。何も変えていない'; return 1; }
  # 1. 足すだけの段（本番の job・設定・plist には触れない）
  stage_new || { abort_pre; return 1; }
  rm -rf $STAGE/render; render $CFG $CFG.rc1-new $SVCPL $ENTPL $STAGE/render || { abort_pre; return 1; }
  $S chown $U:$U $CFG.rc1-new && $S chmod 600 $CFG.rc1-new || { abort_pre; return 1; }
  # 2. 控えを全部そろえる
  copy_atomic $CFG $CFG.$SFX || { abort_pre; return 1; }; MADE+=($CFG.$SFX)
  $S install -o root -g wheel -m 644 $SVCPL $ROOT/etc/service.plist.$SFX && $S cmp -s $SVCPL $ROOT/etc/service.plist.$SFX || { abort_pre; return 1; }; MADE+=($ROOT/etc/service.plist.$SFX)
  $S install -o root -g wheel -m 644 $ENTPL $ROOT/etc/entry.plist.$SFX && $S cmp -s $ENTPL $ROOT/etc/entry.plist.$SFX || { abort_pre; return 1; }; MADE+=($ROOT/etc/entry.plist.$SFX)
  acl_lines | $S tee $ROOT/etc/run-acl.$SFX >/dev/null && [ "$($S cat $ROOT/etc/run-acl.$SFX)" = "$(acl_lines)" ] || { MADE+=($ROOT/etc/run-acl.$SFX); abort_pre; return 1; }; MADE+=($ROOT/etc/run-acl.$SFX)
  : | $S tee $ROOT/etc/run-acl-added.$SFX >/dev/null || { abort_pre; return 1; }; MADE+=($ROOT/etc/run-acl-added.$SFX)
  [ "$(unfinished)" = 0 ] && [ "$(established)" = 0 ] || { echo '控えを作る間に job か接続が増えた'; abort_pre; return 1; }
  # 3. 切替（ここから先の失敗は rollback --force）
  echo "switch_start at=$(date '+%H:%M:%S') svc_pid=$(jobpid $SVC) ent_pid=$(jobpid $ENT)"
  FORCE=1
  local l p i ok a b m pid
  for l in $ENT $SVC; do $S launchctl bootout system/$l; echo "bootout $l rc=$?"; wait_gone $l || { echo "job $l が外れない。戻す"; rollback; return 1; }; done
  ok=0; for i in $(seq 1 15); do [ "$(listening $EPORT)" = 0 ] && [ "$(listening $UPORT)" = 0 ] && { ok=1; break; }; sleep 1; done
  [ $ok = 1 ] || { echo '待ち受けが残っている。戻す'; rollback; return 1; }
  for p in $(awk '{print $2}' $STAGE/render/sockets.txt); do [[ $p == $ROOT/run/* ]] && $S rm -f $p; done
  for l in "$ACL1" "$ACL2"; do
    if [ "$(acl_lines | grep -c -F "$l")" = 0 ]; then $S chmod +a "$l" $ROOT/run && echo "$l" | $S tee -a $ROOT/etc/run-acl-added.$SFX >/dev/null || { echo 'ACL を足せない。戻す'; rollback; return 1; }; fi
  done
  $S mv $CFG.rc1-new $CFG || { echo '設定を置けない。戻す'; rollback; return 1; }
  $S install -o root -g wheel -m 644 $STAGE/render/$SVC.plist $SVCPL || { echo 'service の plist を置けない。戻す'; rollback; return 1; }
  $S launchctl bootstrap system $SVCPL || { echo 'service の bootstrap が失敗。戻す'; rollback; return 1; }
  sleep 2
  pid=$(jobpid $SVC); [ -z "$pid" ] || { echo "接続の前に worker が動いている（pid=$pid）。戻す"; rollback; return 1; }
  echo 'worker_pid_before_first_connect=（空。接続が来るまで起動しない）'
  while read -r l p m; do
    [ -n "$l" ] || continue
    a=$($S stat -f %Lp $p 2>/dev/null); b=$(conn_as nobody $p)
    echo "socket ${p:t} principal=$l mode=$a want=$m as_nobody=$b"
    [ "$a" = "$m" ] && [ "$b" != connect_ok ] || { echo 'socket の mode か届き方が想定と違う。戻す'; rollback; return 1; }
  done < $STAGE/render/sockets.txt
  p=$(awk -v n=$EPRIN '$1==n{print $2}' $STAGE/render/sockets.txt)
  a=$(conn_as $EU $p); sleep 2; pid=$(jobpid $SVC)
  echo "entry_user_connect=$a worker_pid_after_connect=$pid"
  [ "$a" = connect_ok ] && [ -n "$pid" ] || { echo '入口の user の接続で worker が起動しない。戻す'; $S tail -n 5 $ROOT/log/service.err.log | cut -c1-240; rollback; return 1; }
  [ "$(ps eww -p $pid 2>/dev/null | grep -c RELEASE_SERVICE_IDLE_GRACE_MS)" = 0 ] && [ "$($S launchctl print system/$SVC | grep -c RELEASE_SERVICE_IDLE_GRACE_MS)" = 0 ] || { echo 'worker に検証用の環境変数が在る。戻す'; rollback; return 1; }
  $S tail -n 3 $ROOT/log/service.err.log | sed -E 's#https?://[^ "]+#<url>#g' | cut -c1-240
  $S install -o root -g wheel -m 644 $STAGE/render/$ENT.plist $ENTPL || { echo '入口の plist を置けない。戻す'; rollback; return 1; }
  $S launchctl bootstrap system $ENTPL || { echo '入口の bootstrap が失敗。戻す'; rollback; return 1; }
  ok=0; for i in $(seq 1 150); do sleep 2; [ "$(listening $EPORT)" != 0 ] && { ok=1; break; }; done
  [ $ok = 1 ] || { echo '入口が起動しない（正規の経路からの取得を含む）。戻す'; rollback; return 1; }
  i=''; for ok in 1 2 3 4 5; do i=$(tools_count $MARK) && [ -n "$i" ] && break; sleep 2; done
  [ -n "$i" ] && [ "$i" -gt 0 ] || { echo "入口の一覧に $MARK が無い。戻す"; rollback; return 1; }
  echo "switch_ok at=$(date '+%H:%M:%S') mark_in_list=$i"
  status
}

case $CMD in
  render) need_commit; [ -n "$OUT" ] && [ -f "$A_CFG" ] && [ -f "$A_SVP" ] && [ -f "$A_ENP" ] || bad 'render には --config --service-plist --entry-plist --out が要る'; render $A_CFG - $A_SVP $A_ENP $OUT; rc=$?; echo "render_exit=$rc"; exit $rc ;;
  plan) plan; rc=$?; echo "plan_exit=$rc"; exit $rc ;;
  apply) apply; rc=$?; echo "apply_exit=$rc"; exit $rc ;;
  rollback) rollback; rc=$?; echo "rollback_exit=$rc"; exit $rc ;;
  status) status ;;
  *) echo 'usage: rc1-switch.sh render | plan | apply | rollback [--force] | status'; exit 2 ;;
esac
