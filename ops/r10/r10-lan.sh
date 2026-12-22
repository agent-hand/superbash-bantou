#!/bin/zsh
# agent-hand/superbash#10: mac200 の release service を候補版へ差し替え、LAN 用の socket・固定ポリシー・受け渡し口の待ち受けを足す（mac200 の上で実行）。
# 使い方: r10-lan.sh apply <tgz の sha256> | rollback | status | selftest
# 要る物（~/r4-stage）: superbash-bantou-0.9.0.tgz.new、r10-config.cjs、r10-params.json
# 控え: pkg/package.$SFX、pkg/<tgz>.$SFX、etc/config.json.$SFX。rollback はそこから戻す。
# 触らない物: 入口（superbash）の plist、署名の keychain、TLS の証明書と鍵、台帳。logout・再起動はしない。
set -u
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
ROOT=/var/db/superbash-release
STAGE=$HOME/r4-stage
TGZ=superbash-bantou-0.9.0.tgz
SVC=io.agent-hand.release-service
U=_sbrelease
SFX=pre-r10
CFG=$ROOT/etc/config.json
PARAMS=$STAGE/r10-params.json

lan_sock() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).socketPath)' $PARAMS; }

# LAN 用の socket は run/ の直下の <名前>.sock だけ（/ と .. を含む物、remote.sock は不可）。root で消す対象なので厳しく見る
valid_lan() {
  local p=$1 b
  b=${p#$ROOT/run/}
  [ "$ROOT/run/$b" = "$p" ] || return 1
  [ -n "$b" ] || return 1
  [[ $b == */* || $b == .* || $b == *..* || $b != *.sock || $b == remote.sock ]] && return 1
  [[ $b == *[^A-Za-z0-9._-]* ]] && return 1
  return 0
}

svc_pid() { sudo -n launchctl print system/$SVC 2>/dev/null | awk '$1=="pid" && $2=="="{print $3; exit}'; }

can_connect() { # <socket>: 実際に接続できるか（file があるだけでは成功としない）
  sudo -n node -e 'const s=require("net").createConnection(process.argv[1]);const t=setTimeout(()=>process.exit(1),3000);s.on("connect",()=>{clearTimeout(t);s.destroy();process.exit(0)});s.on("error",()=>process.exit(1))' $1
}

restart() { # <待つ socket>...: 新しい pid で動き、pid が安定し、全 socket へ接続できた時だけ成功
  local old new again s ok i
  old=$(svc_pid)
  sudo -n launchctl kickstart -k system/$SVC || return 1
  ok=0
  for i in 1 2 3 4 5 6 7 8 9 10; do
    sleep 2
    new=$(svc_pid)
    [ -n "$new" ] && [ "$new" != "$old" ] || continue
    ok=1; for s in "$@"; do can_connect $s || ok=0; done
    [ $ok = 1 ] && break
  done
  sudo -n launchctl print system/$SVC 2>/dev/null | grep -E '^\s*(state|pid|username) =' | tr -s ' \t' ' ' | tr '\n' ';'; echo
  sudo -n tail -n 3 $ROOT/log/service.err.log | cut -c1-240
  [ $ok = 1 ] || { echo "起動を確認できない（old_pid=${old:-なし} new_pid=${new:-なし}）"; return 1; }
  sleep 4; again=$(svc_pid)
  [ "$again" = "$new" ] || { echo "pid が安定しない（$new → ${again:-なし}）。再起動を繰り返している"; return 1; }
  for s in "$@"; do can_connect $s || { echo "socket へ接続できない: $s"; return 1; }; done
  echo "restart_ok pid=$new"
}

status() {
  sudo -n launchctl print system/$SVC 2>/dev/null | grep -E '^\s*(state|pid|username) =' | tr -s ' \t' ' ' | tr '\n' ';'; echo
  sudo -n ls -la $ROOT/pkg $ROOT/run | cut -c1-110
  sudo -n ls -la $ROOT/etc | grep -E 'config' | cut -c1-110
  sudo -n node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify({sockets:c.sockets.map(s=>[s.path,s.principal,s.mode]),listen:c.upload.listen,publicBase:c.upload.publicBase,policies:Object.keys(c.policies||{})}))' $CFG
  sudo -n lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E ':(8443|7391|1739[0-9]) ' | awk '{print $1, $3, $9}' | sort -u
}

# 写しを別名へ書き切り、中身を比べてから rename する（途中で止まった不完全な file を正の名前に置かない）
copy_atomic() { # <src> <dst>
  sudo -n rm -f $2.tmp || return 1
  sudo -n cp -p $1 $2.tmp && sudo -n cmp -s $1 $2.tmp && sudo -n mv $2.tmp $2 && return 0
  sudo -n rm -f $2.tmp
  return 1
}

rollback() {
  if ! sudo -n test -d $ROOT/pkg/package.$SFX; then
    if sudo -n sh -c "ls -d $ROOT/pkg/package.$SFX.restored-* >/dev/null 2>&1"; then
      echo '控えは退避済み（前の rollback で戻し済み）。変更せず、service の状態だけ確かめる'
      can_connect $ROOT/run/remote.sock && { echo '動いている'; return 0; }
      echo 'remote.sock へ接続できない'; return 1
    fi
    echo '控えが無い（未適用）'; return 1
  fi
  # 未登録製品の job が未完了のまま旧版へ戻すと、旧版の回復で project-unknown になる。手動の rollback は未完了が 0 件の時だけ進める（apply の中からは force）
  local unfinished
  unfinished=$(cd / && sudo -n -u $U /usr/bin/sqlite3 -readonly $ROOT/data/ledger.sqlite "select count(*) from jobs where state not in ('succeeded','failed') or (state='failed' and error_code='interrupted')" 2>/dev/null)
  if [ "${1:-}" != force ] && [ "$unfinished" != 0 ]; then echo "終わっていない job がある、または台帳が読めない（${unfinished:-読めない}）。何も変えていない。承知の上で戻す時は rollback force"; return 1; fi
  local lan; lan=$(lan_sock 2>/dev/null)
  if [ -n "$lan" ] && ! valid_lan "$lan"; then echo "LAN 用の socket の path が不正なので消さない: $lan"; lan=''; fi
  if sudo -n test -f $CFG.$SFX; then copy_atomic $CFG.$SFX $CFG || { echo '設定を戻せない'; return 1; }; fi
  # 控えは消費しない（写して戻す）。起動が失敗しても、同じ rollback をやり直せる
  sudo -n rm -rf $ROOT/pkg/package.restoring $ROOT/pkg/package.r10-failed || return 1
  sudo -n cp -a $ROOT/pkg/package.$SFX $ROOT/pkg/package.restoring || return 1
  if sudo -n test -e $ROOT/pkg/package; then sudo -n mv $ROOT/pkg/package $ROOT/pkg/package.r10-failed || return 1; fi
  sudo -n mv $ROOT/pkg/package.restoring $ROOT/pkg/package || return 1
  if sudo -n test -f $ROOT/pkg/$TGZ.$SFX; then copy_atomic $ROOT/pkg/$TGZ.$SFX $ROOT/pkg/$TGZ || { echo 'tgz を戻せない'; return 1; }; fi
  [ -n "$lan" ] && sudo -n rm -f $lan
  restart $ROOT/run/remote.sock || return 1
  # 起動まで確かめた後にだけ、控えを別名へ退ける（消さない。次の apply が出来るようにする）。失敗は隠さない
  local ts bad=0; ts=$(date +%Y%m%d%H%M%S)
  sudo -n mv $ROOT/pkg/package.$SFX $ROOT/pkg/package.$SFX.restored-$ts || bad=1
  if sudo -n test -f $ROOT/pkg/$TGZ.$SFX; then sudo -n mv $ROOT/pkg/$TGZ.$SFX $ROOT/pkg/$TGZ.$SFX.restored-$ts || bad=1; fi
  if sudo -n test -f $CFG.$SFX; then sudo -n mv $CFG.$SFX $CFG.$SFX.restored-$ts || bad=1; fi
  sudo -n rm -rf $ROOT/pkg/package.r10-failed || bad=1
  if [ $bad = 1 ]; then echo '戻して起動は確かめたが、控えの退避か後片付けが失敗した。次の apply の前に pkg/ と etc/ の *.pre-r10 を確かめる'; return 4; fi
  echo '戻した'
}

apply() {
  local want=$1 new=$STAGE/$TGZ.new
  [ -f $new ] || { echo "新しい tgz が無い: $new"; return 1; }
  [ -f $STAGE/r10-config.cjs ] && [ -f $PARAMS ] || { echo 'r10-config.cjs か r10-params.json が無い'; return 1; }
  [ "$(shasum -a 256 $new | cut -d' ' -f1)" = "$want" ] || { echo 'tgz の sha256 が違う'; return 1; }
  sudo -n test -e $ROOT/pkg/package.$SFX && { echo '控えが既にある（適用済みか、前の実行の残り）。何もしない'; return 1; }
  sudo -n test -e $CFG.$SFX && { echo '設定の控えが既にある。何もしない'; return 1; }
  sudo -n test -e $ROOT/pkg/$TGZ.$SFX && { echo 'tgz の控えが既にある。何もしない'; return 1; }
  sudo -n test -d $ROOT/pkg/package || { echo '今の package が無い。何もしない'; return 1; }
  local lan; lan=$(lan_sock) || { echo 'params が読めない'; return 1; }
  valid_lan "$lan" || { echo "LAN 用の socket の path が不正（run/ 直下の <名前>.sock だけ）: $lan"; return 1; }
  local active
  active=$(cd / && sudo -n -u $U /usr/bin/sqlite3 -readonly $ROOT/data/ledger.sqlite "select count(*) from jobs where state not in ('succeeded','failed') or (state='failed' and error_code='interrupted')" 2>&1) || { echo "台帳が読めない（何も変えていない）: $active" | cut -c1-200; return 1; }
  [ "$active" = 0 ] || { echo "終わっていない job がある（$active 件）。何も変えていない"; return 1; }
  echo 'active_jobs=0'
  # 控えを先に全部そろえる（別名へ書き切って rename）。そろうまで本体には触れない
  copy_atomic $CFG $CFG.$SFX || { echo '設定の控えが作れない（何も変えていない）'; return 1; }
  if sudo -n test -f $ROOT/pkg/$TGZ; then
    copy_atomic $ROOT/pkg/$TGZ $ROOT/pkg/$TGZ.$SFX || { sudo -n rm -f $CFG.$SFX; echo 'tgz の控えが作れない（何も変えていない）'; return 1; }
  fi
  sudo -n mv $ROOT/pkg/package $ROOT/pkg/package.$SFX || { sudo -n rm -f $CFG.$SFX $ROOT/pkg/$TGZ.$SFX; echo 'package を退けられない（何も変えていない）'; return 1; }
  if ! { sudo -n cp $new $ROOT/pkg/$TGZ && sudo -n tar -xzf $ROOT/pkg/$TGZ -C $ROOT/pkg && sudo -n chown -R $U:$U $ROOT/pkg/package $ROOT/pkg/$TGZ && sudo -n chmod -R go+rX $ROOT/pkg/package $ROOT/pkg/$TGZ; }; then echo '展開が失敗。戻す'; rollback force; return 1; fi
  local n=$(sudo -n grep -c -E 'claimDownload|O_NOFOLLOW' $ROOT/pkg/package/service/dist/release-service.mjs)
  [ "${n:-0}" -gt 0 ] || { echo '新しい dist に取得口の実装が無い。戻す'; rollback force; return 1; }
  echo "dist_marker_lines=$n"
  sudo -n node $STAGE/r10-config.cjs $CFG $PARAMS || { echo '設定の書き換えが失敗。戻す'; rollback force; return 1; }
  restart $ROOT/run/remote.sock $lan || { echo '起動が失敗。戻す'; rollback force; return 1; }
  echo "pkg_tgz_sha256=$(sudo -n shasum -a 256 $ROOT/pkg/$TGZ | cut -d' ' -f1)"
  status
}

selftest() { # sudo を使わない検査だけ
  local p want got bad=0
  for p in "$ROOT/run/lan.sock:ok" "$ROOT/run/a-b_1.sock:ok" "$ROOT/run/../etc/x.sock:ng" "$ROOT/run/sub/x.sock:ng" "$ROOT/run/remote.sock:ng" "$ROOT/run/.sock:ng" "$ROOT/run/x..sock:ng" "$ROOT/run/x.txt:ng" "$ROOT/run/:ng" "/tmp/x.sock:ng" "$ROOT/run/a b.sock:ng" "$ROOT/run/x.sock/../../etc/config.json:ng" ":ng"; do
    want=${p##*:}; if valid_lan "${p%:*}"; then got=ok; else got=ng; fi
    [ $got = $want ] || { echo "selftest 不一致: ${p%:*} want=$want got=$got"; bad=1; }
  done
  echo "selftest_bad=$bad"; return $bad
}

case "${1:-}" in
  apply) apply "${2:-}"; rc=$?; echo "apply_exit=$rc"; exit $rc ;;
  rollback) rollback "${2:-}"; rc=$?; echo "rollback_exit=$rc"; exit $rc ;;
  status) status ;;
  selftest) selftest; exit $? ;;
  *) echo 'usage: r10-lan.sh apply <sha256> | rollback | status | selftest'; exit 2 ;;
esac
