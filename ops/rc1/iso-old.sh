#!/bin/zsh
# rc1-switch.sh の apply / rollback を隔離で試すための、旧形式（常駐）の写しを立てる・片付ける（署名 host の上で実行。macOS）。
# 本番の plist と設定を読み、path・label・port だけを置き換えた 1 組を、別 dir・別 label・loopback の別 port に立てる。
# 本番の service・入口・plist・設定・鍵・台帳は読むだけで、変えない。plist は本番の plist の置き場に置かない。
# 実環境の値は rc1.env から読む（rc1-env.zsh。雛形は rc1.env.example）。
# 使い方: iso-old.sh up | snap | status | down
# 作る物: $RC1_ROOT$RC1_ISO_SUFFIX（down でこの dir 1 つだけ消す）、launchd の一時 job 2 個、loopback の入口と受け渡し口（RC1_ISO_ENTRY_PORT・RC1_ISO_UPLOAD_PORT）。
set -u
RC1_DIR=${0:A:h}
. $RC1_DIR/rc1-env.zsh || exit 2
rc1_env_iso
PROD=$RC1_ROOT
SFX=$RC1_ISO_SUFFIX
P=$PROD$SFX
PSVCL=$RC1_LABEL_SVC
PENTL=$RC1_LABEL_ENT
SVC=$PSVCL$SFX
ENT=$PENTL$SFX
PSVC=$RC1_PLIST_DIR/$PSVCL.plist
PENT=$RC1_PLIST_DIR/$PENTL.plist
U=$RC1_SVC_USER
EU=$RC1_ENTRY_USER
EPORT=$RC1_ISO_ENTRY_PORT
UPORT=$RC1_ISO_UPLOAD_PORT
PEPORT=$RC1_ENTRY_PORT
NODE=$RC1_NODE
STAGE=$RC1_STAGE/iso-old
TGZ=$RC1_OLD_TGZ
S=(sudo -n)

listening() { $S lsof -nP -iTCP:$1 -sTCP:LISTEN 2>/dev/null | grep -c LISTEN; }
jobpid() { $S launchctl print system/$1 2>/dev/null | awk '$1=="pid" && $2=="=" && !f{print $3; f=1}'; }
loaded() { $S launchctl print system/$1 >/dev/null 2>&1; }
prod_line() {
  local l
  for l in $PSVCL $PENTL; do echo "prod $l pid=$(jobpid $l) runs=$($S launchctl print system/$l 2>/dev/null | awk '$1=="runs" && !f{print $3; f=1}')"; done
  echo "prod config_sha16=$($S shasum -a 256 $PROD/etc/config.json 2>/dev/null | cut -c1-16) ledger_bytes=$($S stat -f %z $PROD/data/ledger.sqlite 2>/dev/null) svc_plist=$(shasum -a 256 $PSVC | cut -c1-16) ent_plist=$(shasum -a 256 $PENT | cut -c1-16) run_acl_lines=$($S ls -led $PROD/run | tail -n +2 | wc -l | tr -d ' ')"
}
status() {
  local l
  for l in $SVC $ENT; do echo "iso $l loaded=$(loaded $l && echo yes || echo no) pid=$(jobpid $l)"; done
  echo "iso listen: entry_$EPORT=$(listening $EPORT) upload_$UPORT=$(listening $UPORT) dir=$($S test -d $P && echo yes || echo no)"
  echo '--- 本番'; prod_line
}

up() {
  local l i ok
  $S true 2>/dev/null || { echo 'sudo -n が通らない'; return 1; }
  $S test -e $P && { echo "$P が既にある。何もしない"; return 1; }
  for l in $SVC $ENT; do loaded $l && { echo "job $l が既にある。何もしない"; return 1; }; done
  [ "$(listening $UPORT)" = 0 ] && [ "$(listening $EPORT)" = 0 ] || { echo 'port が使われている。何もしない'; return 1; }
  echo '--- 本番（前）'; prod_line
  rm -rf $STAGE; mkdir -p $STAGE || return 1
  $S mkdir -p $P/data $P/etc $P/run $P/log $P/home $P/pkg $P/entry $P/plists || return 1
  $S cp -Rp $PROD/pkg/package $P/pkg/package && $S cp -p $PROD/pkg/$TGZ $P/pkg/$TGZ || { echo '旧 package を写せない'; return 1; }
  cat > $STAGE/iso-old.cjs <<'EOF'
const fs = require('fs');
const path = require('path');
const [cfgSrc, cfgOut, svcJ, entJ, PROD, P, sfx, uport, eport, peport, tgz] = process.argv.slice(2);
const mapStr = (s) => (s === PROD ? P : s.split(PROD + '/').join(P + '/'));
const walk = (v) => (typeof v === 'string' ? mapStr(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
const c = JSON.parse(fs.readFileSync(cfgSrc, 'utf8'));
if (!Array.isArray(c.sockets) || c.sockets.length === 0) throw new Error('sockets が無い');
if (c.activation) throw new Error('元の設定に activation が既にある（想定と違う）');
// 変えるのは保存先・socket の path・受け渡し口の住所だけ。他は元の写し（鍵は作らない）
c.dataDir = P + '/data';
c.sockets = c.sockets.map((s) => ({ ...s, path: P + '/run/' + path.basename(s.path) }));
if (c.upload && typeof c.upload === 'object') { c.upload.listen = { host: '127.0.0.1', port: Number(uport) }; c.upload.publicBase = 'https://127.0.0.1:' + uport; }
fs.writeFileSync(cfgOut, JSON.stringify(c, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const sv = walk(JSON.parse(fs.readFileSync(svcJ, 'utf8')));
const en = walk(JSON.parse(fs.readFileSync(entJ, 'utf8')));
sv.Label += sfx; en.Label += sfx;
if ((sv.EnvironmentVariables || {}).RELEASE_SERVICE_CONFIG !== P + '/etc/config.json') throw new Error('service の plist の設定の path が想定と違う');
if (sv.Sockets) throw new Error('本番の service の plist に Sockets が在る（旧形式でない）');
const a = en.ProgramArguments;
const i = a.indexOf('--port');
if (i < 0 || a[i + 1] !== peport) throw new Error('入口の plist の --port が想定と違う');
a[i + 1] = eport;
const h = a.indexOf('--host');
if (h < 0 || a[h + 1] !== '127.0.0.1') throw new Error('入口の plist の --host が 127.0.0.1 でない（隔離は loopback だけ）');
if (a[a.length - 1] !== 'file:' + P + '/pkg/' + tgz) throw new Error('入口の plist の toolset の指定が想定と違う');
en.EnvironmentVariables = { ...(en.EnvironmentVariables || {}), npm_config_cache: P + '/entry/npm-cache' };
const bad = JSON.stringify([sv, en]).includes(PROD + '/') || JSON.stringify([sv, en]).includes('"' + PROD + '"');
if (bad) throw new Error('plist に本番の path が残っている');
console.log(JSON.stringify({ svc: sv, ent: en, svcKeys: Object.keys(sv).sort(), entKeys: Object.keys(en).sort(), svcEnv: Object.keys(sv.EnvironmentVariables).sort(), entEnv: Object.keys(en.EnvironmentVariables).sort() }));
EOF
  plutil -convert json -o $STAGE/svc.cur.json $PSVC && plutil -convert json -o $STAGE/ent.cur.json $PENT || { echo '本番の plist を読めない'; return 1; }
  $S $NODE $STAGE/iso-old.cjs $PROD/etc/config.json $P/etc/config.json $STAGE/svc.cur.json $STAGE/ent.cur.json $PROD $P $SFX $UPORT $EPORT $PEPORT $TGZ > $STAGE/out.json || { echo '写しの設定を作れない'; return 1; }
  $NODE -e 'const fs=require("fs");const o=process.argv[1];const r=JSON.parse(fs.readFileSync(o+"/out.json","utf8"));fs.writeFileSync(o+"/svc.new.json",JSON.stringify(r.svc));fs.writeFileSync(o+"/ent.new.json",JSON.stringify(r.ent));console.log("svc_keys="+r.svcKeys.join(",")+" svc_env="+r.svcEnv.join(","));console.log("ent_keys="+r.entKeys.join(",")+" ent_env="+r.entEnv.join(","))' $STAGE || return 1
  plutil -convert xml1 -o $STAGE/$SVC.plist $STAGE/svc.new.json && plutil -convert xml1 -o $STAGE/$ENT.plist $STAGE/ent.new.json || return 1
  plutil -lint $STAGE/$SVC.plist >/dev/null && plutil -lint $STAGE/$ENT.plist >/dev/null || { echo 'plist が不正'; return 1; }
  $S install -o root -g wheel -m 644 $STAGE/$SVC.plist $P/plists/$SVC.plist && $S install -o root -g wheel -m 644 $STAGE/$ENT.plist $P/plists/$ENT.plist || return 1
  rm -f $STAGE/out.json $STAGE/svc.new.json $STAGE/ent.new.json $STAGE/svc.cur.json $STAGE/ent.cur.json $STAGE/$SVC.plist $STAGE/$ENT.plist
  $S chown -R $U:$U $P/data $P/etc $P/run $P/log $P/home $P/pkg || return 1
  $S chown $U:$U $P && $S chmod 755 $P || return 1
  $S chown ${EU}:staff $P/entry && $S chmod 700 $P/entry $P/data $P/etc $P/run $P/log $P/home || return 1
  $S chown root:wheel $P/plists && $S chmod 755 $P/plists || return 1
  # 本番の run/ と同じ 2 行
  $S chmod +a "user:$EU allow list,search" $P/run && $S chmod +a "user:$EU allow list,add_file,file_inherit,only_inherit" $P/run || return 1
  (cd / && $S -u $U sqlite3 -readonly $PROD/data/ledger.sqlite ".backup '$P/data/ledger.sqlite'") || { echo '台帳の写しが失敗'; return 1; }
  echo "ledger_copied bytes=$($S stat -f %z $P/data/ledger.sqlite)"
  $S launchctl bootstrap system $P/plists/$SVC.plist || { echo 'service の bootstrap が失敗'; return 1; }
  ok=0; for i in $(seq 1 20); do sleep 2; [ -n "$(jobpid $SVC)" ] && [ "$(listening $UPORT)" != 0 ] && { ok=1; break; }; done
  [ $ok = 1 ] || { echo '旧形式の service が起動しない'; $S sh -c "tail -n 6 $P/log/*.log" 2>/dev/null | sed -E 's#https?://[^ "]+#<url>#g' | cut -c1-300; return 1; }
  $S launchctl bootstrap system $P/plists/$ENT.plist || { echo '入口の bootstrap が失敗'; return 1; }
  ok=0; for i in $(seq 1 120); do sleep 2; [ "$(listening $EPORT)" != 0 ] && { ok=1; break; }; done
  [ $ok = 1 ] || { echo '入口が起動しない'; status; return 1; }
  echo "old_up_ok svc_pid=$(jobpid $SVC) ent_pid=$(jobpid $ENT)"
  echo '--- run/'; $S ls -led $P/run | cut -c1-140; $S ls -la $P/run | tail -n +2 | cut -c1-120
  status
}

snap() { # rc1-switch.sh の --snapshot に渡す形（config.json・service.plist・entry.plist）
  $S test -e $P/snap && { echo 'snap が既にある'; return 1; }
  $S mkdir -m 700 $P/snap && $S cp -p $P/etc/config.json $P/snap/config.json && $S cp -p $P/plists/$SVC.plist $P/snap/service.plist && $S cp -p $P/plists/$ENT.plist $P/snap/entry.plist || return 1
  echo "snap_ok config=$($S shasum -a 256 $P/snap/config.json | cut -c1-16) svc=$($S shasum -a 256 $P/snap/service.plist | cut -c1-16) ent=$($S shasum -a 256 $P/snap/entry.plist | cut -c1-16)"
}

down() {
  local l bad=0
  for l in $ENT $SVC; do if loaded $l; then $S launchctl bootout system/$l || bad=1; fi; done
  sleep 3
  [ "$(listening $UPORT)" = 0 ] && [ "$(listening $EPORT)" = 0 ] || { echo 'まだ待ち受けが残っている。dir は消さない'; status; return 1; }
  # 消すのは固定の名前の dir 1 つだけ（入口の npm cache・rc1 の退避 dir もこの中）
  [[ -n $SFX && $P == $PROD$SFX && $P != $PROD ]] && $S rm -rf $P || bad=1
  $S test -e $P && bad=1
  echo "down_bad=$bad leftover_jobs=$($S launchctl list | grep -c -- "$SFX") procs=$(ps ax -o command | grep -F -- "$P/" | grep -v -c "grep -F")"; status; return $bad
}

case ${1:-} in
  up) up; rc=$?; echo "up_exit=$rc"; exit $rc ;;
  snap) snap; rc=$?; echo "snap_exit=$rc"; exit $rc ;;
  status) status ;;
  down) down; rc=$?; echo "down_exit=$rc"; exit $rc ;;
  *) echo 'usage: iso-old.sh up | snap | status | down'; exit 2 ;;
esac
