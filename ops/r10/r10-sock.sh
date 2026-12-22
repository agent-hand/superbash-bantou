#!/bin/zsh
# agent-hand/superbash#10 案 (b): release service を候補版へ入れ替え、署名専用の socket（mode 600・主体 r10-sign）を足し、現行の入口（127.0.0.1:7391）の socket をそこへ替える（mac200 の上で実行）。
# 使い方: r10-sock.sh apply <tgz の sha256> | rollback [force] | status
# 要る物（~/r10-sock-stage）: superbash-bantou-0.9.0.tgz.new、r10-sock-config.cjs
# 控え: pkg/package.$SFX、pkg/<tgz>.$SFX、etc/config.json.$SFX、etc/entry.plist.$SFX、etc/run-acl.$SFX。rollback はそこから戻す。
# 変える物: package、config（sockets へ 1 本・policies.r10-sign・grants.r10-sign）、run/ の ACL（入口の user 向けの継承行を 1 行）、入口の plist の RELEASE_SERVICE_SOCKET。
# 触らない物: 入口の URL と port、既存の socket（remote.sock・主体 r4-remote。policies は付けない）、service の plist、受け渡し口、署名の keychain、TLS の証明書と鍵、台帳。logout・再起動はしない。
# 起動し直す物: service（kickstart）と入口（plist を読み直すため bootout → bootstrap）。
set -u
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
ROOT=${R10S_ROOT:-/var/db/superbash-release}
STAGE=${R10S_STAGE:-$HOME/r10-sock-stage}
TGZ=superbash-bantou-0.9.0.tgz
SVC=${R10S_SVC:-io.agent-hand.release-service}
ENT=${R10S_ENT:-io.agent-hand.superbash-release}
ENTPLIST=${R10S_ENTPLIST:-/Library/LaunchDaemons/$ENT.plist}
U=_sbrelease
EU=test
OLDP=r4-remote
NEWP=r10-sign
SFX=pre-r10s
CFG=$ROOT/etc/config.json
OLDSOCK=$ROOT/run/remote.sock
NEWSOCK=$ROOT/run/sign.sock
PLBAK=$ROOT/etc/entry.plist.$SFX
ACLBAK=$ROOT/etc/run-acl.$SFX
EPORT=${R10S_EPORT:-7391}
UPORT=${R10S_UPORT:-8443}
MCP=http://127.0.0.1:$EPORT/mcp
MARK=prepare-download
ACLADD="user:$EU allow read,write,file_inherit,only_inherit"
echo "target: root=$ROOT svc=$SVC ent=$ENT plist=$ENTPLIST entry_port=$EPORT upload_port=$UPORT"

job_pid() { sudo -n launchctl print system/$1 2>/dev/null | awk '$1=="pid" && $2=="="{print $3; exit}'; }
listening() { sudo -n lsof -nP -iTCP:$1 -sTCP:LISTEN 2>/dev/null | grep -c LISTEN; }
established() { sudo -n lsof -nP -iTCP:$EPORT -iTCP:$UPORT 2>/dev/null | grep -c ESTABLISHED; }
unfinished() { cd / && sudo -n -u $U /usr/bin/sqlite3 -readonly $ROOT/data/ledger.sqlite "select count(*) from jobs where state not in ('succeeded','failed') or (state='failed' and error_code='interrupted')" 2>/dev/null; }

can_connect() { # <socket>: root で実際に接続できるか
  sudo -n node -e 'const s=require("net").createConnection(process.argv[1]);const t=setTimeout(()=>process.exit(1),3000);s.on("connect",()=>{clearTimeout(t);s.destroy();process.exit(0)});s.on("error",()=>process.exit(1))' $1
}
conn_as() { # <user> <socket>: その user での接続の結果（connect_ok か errno の名前）を 1 語で返す
  (cd / && sudo -n -u $1 /opt/homebrew/bin/node -e 'const s=require("net").createConnection(process.argv[1]);const t=setTimeout(()=>{console.log("timeout");process.exit(0)},3000);s.on("connect",()=>{clearTimeout(t);console.log("connect_ok");s.destroy()});s.on("error",(e)=>{clearTimeout(t);console.log(e.code)})' $2 2>&1 | tail -1)
}

acl_lines() { sudo -n ls -led $ROOT/run | tail -n +2 | sed -E 's/^ *[0-9]+: //'; }
# 入口の user 向けの継承行の行番号（無ければ空）
acl_inherit_idx() { sudo -n ls -led $ROOT/run | awk -v u="user:$EU" '$2==u && $3=="allow" && $4 ~ /file_inherit/ {sub(":","",$1); print $1; exit}'; }
plist_sock() { /usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:RELEASE_SERVICE_SOCKET' $1 2>/dev/null; }

# 入口の tools/list に <語> が出る行数（session を取れなければ空を返す）
tools_count() {
  local h sid
  h=$(curl -s -m 10 -D - -o /dev/null -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"r10-sock","version":"0"}}}' $MCP)
  sid=$(print -r -- "$h" | tr -d '\r' | awk 'tolower($1)=="mcp-session-id:"{print $2; exit}')
  [ -n "$sid" ] || return 1
  curl -s -m 10 -o /dev/null -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Mcp-Session-Id: $sid" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}' $MCP
  curl -s -m 15 -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Mcp-Session-Id: $sid" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' $MCP | grep -o -- "$1" | wc -l | tr -d ' '
}

restart_svc() { # <接続を確かめる socket>...: 新しい pid で動き、pid が安定し、全部の socket へ接続できた時だけ成功
  local old new again ok i s
  old=$(job_pid $SVC); new=''
  sudo -n launchctl kickstart -k system/$SVC || return 1
  ok=0
  for i in 1 2 3 4 5 6 7 8 9 10; do
    sleep 2
    new=$(job_pid $SVC)
    [ -n "$new" ] && [ "$new" != "$old" ] || continue
    ok=1
    for s in "$@"; do can_connect $s || ok=0; done
    [ "$(listening $UPORT)" != 0 ] || ok=0
    [ $ok = 1 ] && break
  done
  sudo -n tail -n 3 $ROOT/log/service.err.log | cut -c1-240
  [ $ok = 1 ] || { echo "service の起動を確認できない（old_pid=${old:-なし} new_pid=${new:-なし}）"; return 1; }
  sleep 4; again=$(job_pid $SVC)
  [ "$again" = "$new" ] || { echo "service の pid が安定しない（$new → ${again:-なし}）"; return 1; }
  for s in "$@"; do can_connect $s || { echo "socket へ接続できない: ${s:t}"; return 1; }; done
  echo "service_restart_ok pid=$new"
}

# 入口の job を外し、plist を置き、登録し直す。<置く plist> <一覧に MARK を期待: yes|no> <期待する socket>
reload_ent() {
  local src=$1 expect=$2 want=$3 i ok=0 new n
  if sudo -n launchctl print system/$ENT >/dev/null 2>&1; then sudo -n launchctl bootout system/$ENT; echo "bootout_rc=$?"; fi
  for i in $(seq 1 30); do sudo -n launchctl print system/$ENT >/dev/null 2>&1 || { ok=1; break; }; sleep 1; done
  [ $ok = 1 ] || { echo '入口の job が外れない'; return 1; }
  sudo -n install -o root -g wheel -m 644 $src $ENTPLIST || { echo '入口の plist を置けない'; return 1; }
  sudo -n launchctl bootstrap system $ENTPLIST || { echo '入口の bootstrap が失敗'; return 1; }
  ok=0; new=''
  for i in $(seq 1 90); do
    sleep 2
    new=$(job_pid $ENT)
    [ -n "$new" ] && [ "$(listening $EPORT)" != 0 ] && { ok=1; break; }
  done
  [ $ok = 1 ] || { echo "入口の起動を確認できない（pid=${new:-なし}）"; return 1; }
  sudo -n launchctl print system/$ENT | grep -q -F "RELEASE_SERVICE_SOCKET => $want" || { echo "入口の job の socket が期待と違う（期待 ${want:t}）"; return 1; }
  n=''
  for i in 1 2 3 4 5; do n=$(tools_count $MARK) && [ -n "$n" ] && break; sleep 2; done
  [ -n "$n" ] || { echo '入口の tools/list を取れない'; return 1; }
  echo "entry_reload pid=$new socket=${want:t} mark_in_list=$n"
  if [ $expect = yes ]; then [ "$n" -gt 0 ] || { echo "入口の一覧に $MARK が無い"; return 1; }; fi
  echo 'entry_reload_ok'
}

status() {
  local l
  for l in $SVC $ENT; do sudo -n launchctl print system/$l 2>/dev/null | grep -E '^\s*(state|pid|username) =' | tr -s ' \t' ' ' | tr '\n' ';'; echo " <- $l"; done
  sudo -n ls -la $ROOT/pkg | grep -E "package|$TGZ" | cut -c1-110
  sudo -n ls -la $ROOT/etc | grep -E 'config|entry\.plist|run-acl' | cut -c1-110
  echo "pkg_tgz_sha256=$(sudo -n shasum -a 256 $ROOT/pkg/$TGZ | cut -d' ' -f1)"
  sudo -n node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const g={};for(const p of Object.values(c.projects||{}))for(const k of Object.keys(p.grants||{}))g[k]=(g[k]||0)+1;console.log(JSON.stringify({sockets:c.sockets.map(s=>[s.path,s.principal,s.mode]),listen:c.upload.listen,policies:Object.keys(c.policies||{}),projects:Object.keys(c.projects||{}).length,grants:g}))' $CFG
  echo '--- run/'; sudo -n ls -led $ROOT/run; sudo -n ls -le $ROOT/run | tail -n +2
  echo "--- 入口: plist_socket=$(plist_sock $ENTPLIST) job_socket=$(sudo -n launchctl print system/$ENT 2>/dev/null | awk '$1=="RELEASE_SERVICE_SOCKET"{print $3; exit}')"
  for l in $EU $U nobody; do echo "  ${OLDSOCK:t} as $l: $(conn_as $l $OLDSOCK)  ${NEWSOCK:t} as $l: $(conn_as $l $NEWSOCK)"; done
  sudo -n lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E ":($UPORT|$EPORT) " | awk '{print $1, $2, $3, $9}' | sort -u
  echo "unfinished_jobs=$(unfinished) established=$(established) mark_in_list=$(tools_count $MARK)"
}

# 写しを別名へ書き切り、中身を比べてから rename する
copy_atomic() { # <src> <dst>
  sudo -n rm -f $2.tmp || return 1
  sudo -n cp -p $1 $2.tmp && sudo -n cmp -s $1 $2.tmp && sudo -n mv $2.tmp $2 && return 0
  sudo -n rm -f $2.tmp
  return 1
}

rollback() {
  if ! sudo -n test -d $ROOT/pkg/package.$SFX; then
    if sudo -n sh -c "ls -d $ROOT/pkg/package.$SFX.restored-* >/dev/null 2>&1"; then
      echo '控えは退避済み（前の rollback で戻し済み）。変更せず、状態だけ確かめる'
      can_connect $OLDSOCK && [ "$(listening $EPORT)" != 0 ] && { echo '動いている'; return 0; }
      echo 'socket か入口へ届かない'; return 1
    fi
    echo '控えが無い（未適用）'; return 1
  fi
  sudo -n test -f $PLBAK || { echo '入口の plist の控えが無い。何も変えていない'; return 1; }
  # 未登録製品の job が未完了のまま旧版へ戻すと、旧版の回復で project-unknown になる。手動の rollback は未完了が 0 件の時だけ進める（apply の中からは force）
  local un; un=$(unfinished)
  if [ "${1:-}" != force ] && [ "$un" != 0 ]; then echo "終わっていない job がある、または台帳が読めない（${un:-読めない}）。何も変えていない。承知の上で戻す時は rollback force"; return 1; fi
  if sudo -n test -f $CFG.$SFX; then copy_atomic $CFG.$SFX $CFG || { echo '設定を戻せない'; return 1; }; fi
  # 控えは消費しない（写して戻す）。起動が失敗しても、同じ rollback をやり直せる
  sudo -n rm -rf $ROOT/pkg/package.restoring $ROOT/pkg/package.r10s-failed || return 1
  sudo -n cp -a $ROOT/pkg/package.$SFX $ROOT/pkg/package.restoring || return 1
  if sudo -n test -e $ROOT/pkg/package; then sudo -n mv $ROOT/pkg/package $ROOT/pkg/package.r10s-failed || return 1; fi
  sudo -n mv $ROOT/pkg/package.restoring $ROOT/pkg/package || return 1
  if sudo -n test -f $ROOT/pkg/$TGZ.$SFX; then copy_atomic $ROOT/pkg/$TGZ.$SFX $ROOT/pkg/$TGZ || { echo 'tgz を戻せない'; return 1; }; fi
  # ACL: 足した継承行だけを行番号で外し、適用前の記録と比べる
  local idx aclbad=0
  idx=$(acl_inherit_idx)
  if [ -n "$idx" ]; then sudo -n chmod -a# $idx $ROOT/run || aclbad=1; fi
  if sudo -n test -f $ACLBAK; then [ "$(acl_lines)" = "$(sudo -n cat $ACLBAK)" ] || aclbad=1; else aclbad=1; fi
  echo "acl_restore idx=${idx:-なし} bad=$aclbad"; sudo -n ls -led $ROOT/run
  sudo -n rm -f $NEWSOCK
  restart_svc $OLDSOCK || return 1
  sudo -n test -e $NEWSOCK && { echo '署名専用の socket が残っている'; return 1; }
  reload_ent $PLBAK no $OLDSOCK || return 1
  [ "$(conn_as $EU $OLDSOCK)" = connect_ok ] || { echo "入口の user が ${OLDSOCK:t} へ届かない"; return 1; }
  [ $aclbad = 0 ] || { echo 'run/ の ACL が適用前の記録と一致しない。控えは残した。ls -led で確かめる'; return 4; }
  # 起動まで確かめた後にだけ、控えを別名へ退ける（消さない）
  local ts bad=0 f; ts=$(date +%Y%m%d%H%M%S)
  sudo -n mv $ROOT/pkg/package.$SFX $ROOT/pkg/package.$SFX.restored-$ts || bad=1
  for f in $ROOT/pkg/$TGZ.$SFX $CFG.$SFX $PLBAK $ACLBAK; do
    if sudo -n test -f $f; then sudo -n mv $f $f.restored-$ts || bad=1; fi
  done
  sudo -n rm -rf $ROOT/pkg/package.r10s-failed || bad=1
  if [ $bad = 1 ]; then echo "戻して起動は確かめたが、控えの退避か後片付けが失敗した。次の apply の前に pkg/ と etc/ の *.$SFX を確かめる"; return 4; fi
  echo '戻した'
}

apply() {
  local want=$1 new=$STAGE/$TGZ.new f
  [ -n "$want" ] || { echo 'sha256 を渡す'; return 1; }
  [ -f $new ] || { echo "新しい tgz が無い: $new"; return 1; }
  [ -f $STAGE/r10-sock-config.cjs ] || { echo 'r10-sock-config.cjs が無い'; return 1; }
  [ "$(shasum -a 256 $new | cut -d' ' -f1)" = "$want" ] || { echo 'tgz の sha256 が違う'; return 1; }
  for f in $ROOT/pkg/package.$SFX $CFG.$SFX $ROOT/pkg/$TGZ.$SFX $PLBAK $ACLBAK; do
    sudo -n test -e $f && { echo "控えが既にある（適用済みか、前の実行の残り）。何もしない: ${f:t}"; return 1; }
  done
  sudo -n test -d $ROOT/pkg/package && sudo -n test -f $ROOT/pkg/$TGZ || { echo '今の package か tgz が無い。何もしない'; return 1; }
  [ -n "$(job_pid $SVC)" ] && [ -n "$(job_pid $ENT)" ] || { echo 'service か入口の job が動いていない。何もしない'; return 1; }
  sudo -n test -f $ENTPLIST || { echo '入口の plist が無い。何もしない'; return 1; }
  sudo -n test -e $NEWSOCK && { echo '署名専用の socket の path が既にある。何もしない'; return 1; }
  [ -z "$(acl_inherit_idx)" ] || { echo 'run/ に継承の ACL が既にある。何もしない'; return 1; }
  local active est
  active=$(unfinished)
  [ "$active" = 0 ] || { echo "終わっていない job がある、または台帳が読めない（${active:-読めない}）。何も変えていない"; return 1; }
  est=$(established)
  # 既定は拒否。R10S_ALLOW_EST=1 を明示した時だけ、確立済みの接続（idle の keep-alive）を切って進める
  if [ "$est" != 0 ] && [ "${R10S_ALLOW_EST:-}" != 1 ]; then echo "$EPORT・$UPORT に確立済みの接続がある（$est 本）。何も変えていない"; return 1; fi
  [ "$est" = 0 ] || echo "allow_established=$est（R10S_ALLOW_EST=1。入口の起動し直しで切れる）"
  echo 'active_jobs=0 established=0'
  # 新しい plist を stage で作り、差が socket の 1 か所だけである事を確かめる（本体にはまだ触れない）
  local pc=$STAGE/entry.plist.cur pn=$STAGE/entry.plist.new nd
  rm -f $pc $pn
  sudo -n cat $ENTPLIST > $pc && cp $pc $pn || { echo '入口の plist を読めない（何も変えていない）'; return 1; }
  [ "$(plist_sock $pc)" = $OLDSOCK ] || { echo "入口の plist の socket が想定と違う（何も変えていない）: $(plist_sock $pc)"; return 1; }
  /usr/libexec/PlistBuddy -c "Set :EnvironmentVariables:RELEASE_SERVICE_SOCKET $NEWSOCK" $pn && plutil -lint $pn >/dev/null || { echo '新しい plist を作れない（何も変えていない）'; return 1; }
  nd=$(diff <(plutil -convert xml1 -o - $pc) <(plutil -convert xml1 -o - $pn) | grep -c '^[<>]')
  [ "$nd" = 2 ] && [ "$(plist_sock $pn)" = $NEWSOCK ] || { echo "新しい plist の差が想定と違う（$nd 行。何も変えていない）"; return 1; }
  echo 'plist_diff_lines=2'
  # 控えを先に全部そろえる。そろうまで本体には触れない
  local made=()
  undo_bak() { [ ${#made} -gt 0 ] && sudo -n rm -f $made; }
  copy_atomic $CFG $CFG.$SFX || { echo '設定の控えが作れない（何も変えていない）'; return 1; }; made+=($CFG.$SFX)
  copy_atomic $ROOT/pkg/$TGZ $ROOT/pkg/$TGZ.$SFX || { undo_bak; echo 'tgz の控えが作れない（何も変えていない）'; return 1; }; made+=($ROOT/pkg/$TGZ.$SFX)
  sudo -n install -o root -g wheel -m 644 $pc $PLBAK && sudo -n cmp -s $pc $PLBAK || { undo_bak; sudo -n rm -f $PLBAK; echo 'plist の控えが作れない（何も変えていない）'; return 1; }; made+=($PLBAK)
  acl_lines | sudo -n tee $ACLBAK >/dev/null && [ "$(sudo -n cat $ACLBAK)" = "$(acl_lines)" ] || { undo_bak; sudo -n rm -f $ACLBAK; echo 'ACL の記録が作れない（何も変えていない）'; return 1; }; made+=($ACLBAK)
  sudo -n mv $ROOT/pkg/package $ROOT/pkg/package.$SFX || { undo_bak; echo 'package を退けられない（何も変えていない）'; return 1; }
  if ! { sudo -n cp $new $ROOT/pkg/$TGZ && sudo -n tar -xzf $ROOT/pkg/$TGZ -C $ROOT/pkg && sudo -n chown -R $U:$U $ROOT/pkg/package $ROOT/pkg/$TGZ && sudo -n chmod -R go+rX $ROOT/pkg/package $ROOT/pkg/$TGZ; }; then echo '展開が失敗。戻す'; rollback force; return 1; fi
  local n=$(sudo -n grep -c -E 'claimDownload|O_NOFOLLOW' $ROOT/pkg/package/service/dist/release-service.mjs)
  [ "${n:-0}" -gt 0 ] || { echo '新しい dist に取得口の実装が無い。戻す'; rollback force; return 1; }
  echo "dist_marker_lines=$n"
  sudo -n node $STAGE/r10-sock-config.cjs $CFG $NEWSOCK $NEWP $OLDP || { echo '設定の書き換えが失敗。戻す'; rollback force; return 1; }
  sudo -n chmod +a "$ACLADD" $ROOT/run || { echo 'ACL を足せない。戻す'; rollback force; return 1; }
  restart_svc $OLDSOCK $NEWSOCK || { echo 'service の起動が失敗。戻す'; rollback force; return 1; }
  local m a b c
  m=$(sudo -n stat -f %Lp $NEWSOCK); a=$(conn_as $EU $NEWSOCK); b=$(conn_as nobody $NEWSOCK); c=$(conn_as $EU $OLDSOCK)
  echo "sign_sock mode=$m as_$EU=$a as_nobody=$b / remote_sock as_$EU=$c"
  [ "$m" = 600 ] && [ "$a" = connect_ok ] && [ "$b" = EACCES ] && [ "$c" = connect_ok ] || { echo 'socket の届き方が想定と違う。戻す'; rollback force; return 1; }
  reload_ent $pn yes $NEWSOCK || { echo '入口の切り替えが失敗。戻す'; rollback force; return 1; }
  status
}

case "${1:-}" in
  apply) apply "${2:-}"; rc=$?; echo "apply_exit=$rc"; exit $rc ;;
  rollback) rollback "${2:-}"; rc=$?; echo "rollback_exit=$rc"; exit $rc ;;
  status) status ;;
  *) echo 'usage: r10-sock.sh apply <sha256> | rollback [force] | status'; exit 2 ;;
esac
