#!/bin/zsh
# agent-hand/superbash#10: mac200 の release service と現行の入口（127.0.0.1:7391）を候補版へ入れ替え、入口の主体 r4-remote へ固定ポリシーを足す（mac200 の上で実行）。
# 使い方: r10-entry.sh apply <tgz の sha256> | rollback [force] | status
# 要る物（~/r10-entry-stage）: superbash-bantou-0.9.0.tgz.new、r10-entry-config.cjs
# 控え: pkg/package.$SFX、pkg/<tgz>.$SFX、etc/config.json.$SFX。rollback はそこから戻す。
# 触らない物: 入口と service の plist、socket の構成、受け渡し口（127.0.0.1:8443）、署名の keychain、TLS の証明書と鍵、台帳。logout・再起動はしない。
# 起動し直す物: service（io.agent-hand.release-service）と入口（io.agent-hand.superbash-release）。入口は起動時に command の一覧を固定するため。
set -u
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
ROOT=${R10E_ROOT:-/var/db/superbash-release}
STAGE=${R10E_STAGE:-$HOME/r10-entry-stage}
TGZ=superbash-bantou-0.9.0.tgz
SVC=${R10E_SVC:-io.agent-hand.release-service}
ENT=${R10E_ENT:-io.agent-hand.superbash-release}
U=_sbrelease
PRINCIPAL=r4-remote
SFX=pre-r10e
CFG=$ROOT/etc/config.json
SOCK=$ROOT/run/remote.sock
EPORT=${R10E_EPORT:-7391}
UPORT=${R10E_UPORT:-8443}
MCP=http://127.0.0.1:$EPORT/mcp
MARK=prepare-download
echo "target: root=$ROOT svc=$SVC ent=$ENT entry_port=$EPORT upload_port=$UPORT"

job_pid() { sudo -n launchctl print system/$1 2>/dev/null | awk '$1=="pid" && $2=="="{print $3; exit}'; }
listening() { sudo -n lsof -nP -iTCP:$1 -sTCP:LISTEN 2>/dev/null | grep -c LISTEN; }
established() { sudo -n lsof -nP -iTCP:$EPORT -iTCP:$UPORT 2>/dev/null | grep -c ESTABLISHED; }
unfinished() { cd / && sudo -n -u $U /usr/bin/sqlite3 -readonly $ROOT/data/ledger.sqlite "select count(*) from jobs where state not in ('succeeded','failed') or (state='failed' and error_code='interrupted')" 2>/dev/null; }

can_connect() { # <socket>: 実際に接続できるか（file があるだけでは成功としない）
  sudo -n node -e 'const s=require("net").createConnection(process.argv[1]);const t=setTimeout(()=>process.exit(1),3000);s.on("connect",()=>{clearTimeout(t);s.destroy();process.exit(0)});s.on("error",()=>process.exit(1))' $1
}

# 入口の tools/list に <語> が出る行数（session を取れなければ空を返す）
tools_count() {
  local h sid
  h=$(curl -s -m 10 -D - -o /dev/null -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"r10-entry","version":"0"}}}' $MCP)
  sid=$(print -r -- "$h" | tr -d '\r' | awk 'tolower($1)=="mcp-session-id:"{print $2; exit}')
  [ -n "$sid" ] || return 1
  curl -s -m 10 -o /dev/null -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Mcp-Session-Id: $sid" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}' $MCP
  curl -s -m 15 -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Mcp-Session-Id: $sid" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' $MCP | grep -o -- "$1" | wc -l | tr -d ' '
}

restart_svc() { # 新しい pid で動き、pid が安定し、socket へ接続できた時だけ成功
  local old new again ok i
  old=$(job_pid $SVC)
  sudo -n launchctl kickstart -k system/$SVC || return 1
  ok=0
  for i in 1 2 3 4 5 6 7 8 9 10; do
    sleep 2
    new=$(job_pid $SVC)
    [ -n "$new" ] && [ "$new" != "$old" ] || continue
    can_connect $SOCK && [ "$(listening $UPORT)" != 0 ] && { ok=1; break; }
  done
  sudo -n tail -n 3 $ROOT/log/service.err.log | cut -c1-240
  [ $ok = 1 ] || { echo "service の起動を確認できない（old_pid=${old:-なし} new_pid=${new:-なし}）"; return 1; }
  sleep 4; again=$(job_pid $SVC)
  [ "$again" = "$new" ] || { echo "service の pid が安定しない（$new → ${again:-なし}）"; return 1; }
  can_connect $SOCK || { echo 'socket へ接続できない'; return 1; }
  echo "service_restart_ok pid=$new"
}

restart_ent() { # <期待: yes|no>: 入口を起動し直し、tools/list に MARK が出るか（yes）・出ないか（no）を確かめる
  local expect=$1 old new n i ok=0
  old=$(job_pid $ENT)
  sudo -n launchctl kickstart -k system/$ENT || return 1
  for i in $(seq 1 60); do
    sleep 2
    new=$(job_pid $ENT)
    [ -n "$new" ] && [ "$new" != "$old" ] && [ "$(listening $EPORT)" != 0 ] && { ok=1; break; }
  done
  [ $ok = 1 ] || { echo "入口の起動を確認できない（old_pid=${old:-なし} new_pid=${new:-なし}）"; return 1; }
  n=''
  for i in 1 2 3 4 5; do n=$(tools_count $MARK) && [ -n "$n" ] && break; sleep 2; done
  [ -n "$n" ] || { echo '入口の tools/list を取れない'; return 1; }
  echo "entry_restart pid=$new mark_in_list=$n"
  if [ $expect = yes ]; then [ "$n" -gt 0 ] || { echo "入口の一覧に $MARK が無い"; return 1; }; fi
  echo 'entry_restart_ok'
}

status() {
  for l in $SVC $ENT; do sudo -n launchctl print system/$l 2>/dev/null | grep -E '^\s*(state|pid|username) =' | tr -s ' \t' ' ' | tr '\n' ';'; echo " <- $l"; done
  sudo -n ls -la $ROOT/pkg | grep -E "package|$TGZ" | cut -c1-110
  sudo -n ls -la $ROOT/etc | grep -E 'config' | cut -c1-110
  echo "pkg_tgz_sha256=$(sudo -n shasum -a 256 $ROOT/pkg/$TGZ | cut -d' ' -f1)"
  sudo -n node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify({sockets:c.sockets.map(s=>[s.path,s.principal,s.mode]),listen:c.upload.listen,publicBase:c.upload.publicBase,policies:Object.keys(c.policies||{}),projects:Object.keys(c.projects||{}).length}))' $CFG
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
      can_connect $SOCK && [ "$(listening $EPORT)" != 0 ] && { echo '動いている'; return 0; }
      echo 'socket か入口へ届かない'; return 1
    fi
    echo '控えが無い（未適用）'; return 1
  fi
  # 未登録製品の job が未完了のまま旧版へ戻すと、旧版の回復で project-unknown になる。手動の rollback は未完了が 0 件の時だけ進める（apply の中からは force）
  local un; un=$(unfinished)
  if [ "${1:-}" != force ] && [ "$un" != 0 ]; then echo "終わっていない job がある、または台帳が読めない（${un:-読めない}）。何も変えていない。承知の上で戻す時は rollback force"; return 1; fi
  if sudo -n test -f $CFG.$SFX; then copy_atomic $CFG.$SFX $CFG || { echo '設定を戻せない'; return 1; }; fi
  # 控えは消費しない（写して戻す）。起動が失敗しても、同じ rollback をやり直せる
  sudo -n rm -rf $ROOT/pkg/package.restoring $ROOT/pkg/package.r10e-failed || return 1
  sudo -n cp -a $ROOT/pkg/package.$SFX $ROOT/pkg/package.restoring || return 1
  if sudo -n test -e $ROOT/pkg/package; then sudo -n mv $ROOT/pkg/package $ROOT/pkg/package.r10e-failed || return 1; fi
  sudo -n mv $ROOT/pkg/package.restoring $ROOT/pkg/package || return 1
  if sudo -n test -f $ROOT/pkg/$TGZ.$SFX; then copy_atomic $ROOT/pkg/$TGZ.$SFX $ROOT/pkg/$TGZ || { echo 'tgz を戻せない'; return 1; }; fi
  restart_svc || return 1
  restart_ent no || return 1
  # 起動まで確かめた後にだけ、控えを別名へ退ける（消さない）
  local ts bad=0; ts=$(date +%Y%m%d%H%M%S)
  sudo -n mv $ROOT/pkg/package.$SFX $ROOT/pkg/package.$SFX.restored-$ts || bad=1
  if sudo -n test -f $ROOT/pkg/$TGZ.$SFX; then sudo -n mv $ROOT/pkg/$TGZ.$SFX $ROOT/pkg/$TGZ.$SFX.restored-$ts || bad=1; fi
  if sudo -n test -f $CFG.$SFX; then sudo -n mv $CFG.$SFX $CFG.$SFX.restored-$ts || bad=1; fi
  sudo -n rm -rf $ROOT/pkg/package.r10e-failed || bad=1
  if [ $bad = 1 ]; then echo "戻して起動は確かめたが、控えの退避か後片付けが失敗した。次の apply の前に pkg/ と etc/ の *.$SFX を確かめる"; return 4; fi
  echo '戻した'
}

apply() {
  local want=$1 new=$STAGE/$TGZ.new
  [ -n "$want" ] || { echo 'sha256 を渡す'; return 1; }
  [ -f $new ] || { echo "新しい tgz が無い: $new"; return 1; }
  [ -f $STAGE/r10-entry-config.cjs ] || { echo 'r10-entry-config.cjs が無い'; return 1; }
  [ "$(shasum -a 256 $new | cut -d' ' -f1)" = "$want" ] || { echo 'tgz の sha256 が違う'; return 1; }
  sudo -n test -e $ROOT/pkg/package.$SFX && { echo '控えが既にある（適用済みか、前の実行の残り）。何もしない'; return 1; }
  sudo -n test -e $CFG.$SFX && { echo '設定の控えが既にある。何もしない'; return 1; }
  sudo -n test -e $ROOT/pkg/$TGZ.$SFX && { echo 'tgz の控えが既にある。何もしない'; return 1; }
  sudo -n test -d $ROOT/pkg/package && sudo -n test -f $ROOT/pkg/$TGZ || { echo '今の package か tgz が無い。何もしない'; return 1; }
  [ -n "$(job_pid $SVC)" ] && [ -n "$(job_pid $ENT)" ] || { echo 'service か入口の job が動いていない。何もしない'; return 1; }
  local active est
  active=$(unfinished)
  [ "$active" = 0 ] || { echo "終わっていない job がある、または台帳が読めない（${active:-読めない}）。何も変えていない"; return 1; }
  est=$(established)
  [ "$est" = 0 ] || { echo "$EPORT・$UPORT に確立済みの接続がある（$est 本）。何も変えていない"; return 1; }
  echo 'active_jobs=0 established=0'
  # 控えを先に全部そろえる。そろうまで本体には触れない
  copy_atomic $CFG $CFG.$SFX || { echo '設定の控えが作れない（何も変えていない）'; return 1; }
  copy_atomic $ROOT/pkg/$TGZ $ROOT/pkg/$TGZ.$SFX || { sudo -n rm -f $CFG.$SFX; echo 'tgz の控えが作れない（何も変えていない）'; return 1; }
  sudo -n mv $ROOT/pkg/package $ROOT/pkg/package.$SFX || { sudo -n rm -f $CFG.$SFX $ROOT/pkg/$TGZ.$SFX; echo 'package を退けられない（何も変えていない）'; return 1; }
  if ! { sudo -n cp $new $ROOT/pkg/$TGZ && sudo -n tar -xzf $ROOT/pkg/$TGZ -C $ROOT/pkg && sudo -n chown -R $U:$U $ROOT/pkg/package $ROOT/pkg/$TGZ && sudo -n chmod -R go+rX $ROOT/pkg/package $ROOT/pkg/$TGZ; }; then echo '展開が失敗。戻す'; rollback force; return 1; fi
  local n=$(sudo -n grep -c -E 'claimDownload|O_NOFOLLOW' $ROOT/pkg/package/service/dist/release-service.mjs)
  [ "${n:-0}" -gt 0 ] || { echo '新しい dist に取得口の実装が無い。戻す'; rollback force; return 1; }
  echo "dist_marker_lines=$n"
  sudo -n node $STAGE/r10-entry-config.cjs $CFG $PRINCIPAL || { echo '設定の書き換えが失敗。戻す'; rollback force; return 1; }
  restart_svc || { echo 'service の起動が失敗。戻す'; rollback force; return 1; }
  restart_ent yes || { echo '入口の起動が失敗。戻す'; rollback force; return 1; }
  status
}

case "${1:-}" in
  apply) apply "${2:-}"; rc=$?; echo "apply_exit=$rc"; exit $rc ;;
  rollback) rollback "${2:-}"; rc=$?; echo "rollback_exit=$rc"; exit $rc ;;
  status) status ;;
  *) echo 'usage: r10-entry.sh apply <sha256> | rollback [force] | status'; exit 2 ;;
esac
