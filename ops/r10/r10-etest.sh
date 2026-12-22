#!/bin/zsh
# agent-hand/superbash#10: r10-entry.sh の apply・rollback を通すための、本番と同じ形の試験用の写し（mac200 の上で実行）。
# 本番の service・入口・設定・鍵・証明書は書き換えない（pkg と config.json を読むだけ）。
# 使い方: r10-etest.sh up | status | down
# 作る物: /var/db/superbash-release-r10et、launchd の一時 job 2 個（plist は /Library/LaunchDaemons に置かない）、入口 127.0.0.1:17397、受け渡し口 127.0.0.1:8445。
set -u
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
P=/var/db/superbash-release-r10et
PROD=/var/db/superbash-release
S=$HOME/r10-etest-stage
SVC=io.agent-hand.release-service-r10et
ENT=io.agent-hand.superbash-release-r10et
U=_sbrelease
EU=test
UPORT=8445
EPORT=17397
TGZ=superbash-bantou-0.9.0.tgz
SOCK=$P/run/remote.sock

can_connect() { sudo -n node -e 'const s=require("net").createConnection(process.argv[1]);const t=setTimeout(()=>process.exit(1),3000);s.on("connect",()=>{clearTimeout(t);s.destroy();process.exit(0)});s.on("error",()=>process.exit(1))' $SOCK; }
listening() { sudo -n lsof -nP -iTCP:$1 -sTCP:LISTEN 2>/dev/null | grep -c LISTEN; }

status() {
  for l in $SVC $ENT; do sudo -n launchctl print system/$l 2>/dev/null | grep -E '^\s*(state|pid|username|last exit code) =' | tr -s ' \t' ' ' | tr '\n' ';'; echo " <- $l"; done
  echo '--- listen'; sudo -n lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E ":($UPORT|$EPORT) " | awk '{print $1, $3, $9}' | sort -u
  echo '--- dir'; sudo -n ls -la $P $P/run $P/pkg 2>&1 | cut -c1-110
  echo '--- service.err（末尾）'; sudo -n tail -n 6 $P/log/service.err.log 2>/dev/null | sed -E 's#https?://[^ "]+#<url>#g' | cut -c1-300
  echo '--- 入口の log（末尾）'; sudo -n tail -n 6 $P/entry/superbash.err.log $P/entry/superbash.out.log 2>/dev/null | sed -E 's#https?://[^ "]+#<url>#g' | cut -c1-300
  echo '--- 本番（変わっていない事）'
  for l in io.agent-hand.release-service io.agent-hand.superbash-release; do sudo -n launchctl print system/$l 2>/dev/null | grep -E '^\s*(state|pid) =' | tr -s ' \t' ' ' | tr '\n' ';'; echo " <- $l"; done
  sudo -n lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E ':(8443|7391) ' | awk '{print $1, $3, $9}' | sort -u
  echo "prod_tgz_sha256=$(sudo -n shasum -a 256 $PROD/pkg/$TGZ | cut -c1-16) prod_config_sha256=$(sudo -n shasum -a 256 $PROD/etc/config.json | cut -c1-16) prod_pre_r10e=$(sudo -n sh -c "ls -d $PROD/pkg/*pre-r10e* $PROD/etc/*pre-r10e* 2>/dev/null" | wc -l | tr -d ' ')"
}

up() {
  sudo -n test -e $P && { echo "$P が既にある。何もしない"; return 1; }
  for l in $SVC $ENT; do sudo -n launchctl print system/$l >/dev/null 2>&1 && { echo "job $l が既にある。何もしない"; return 1; }; done
  [ "$(listening $UPORT)" = 0 ] && [ "$(listening $EPORT)" = 0 ] || { echo 'port が使われている。何もしない'; return 1; }
  sudo -n test -d $PROD/pkg/package && sudo -n test -f $PROD/pkg/$TGZ || { echo '本番の package か tgz が読めない'; return 1; }

  sudo -n mkdir -p $P/data $P/etc $P/run $P/log $P/home $P/pkg $P/entry || return 1
  sudo -n cp -R $PROD/pkg/package $P/pkg/package || return 1
  sudo -n cp -p $PROD/pkg/$TGZ $P/pkg/$TGZ || return 1
  sudo -n chown -R $U:$U $P/data $P/etc $P/run $P/log $P/home $P/pkg || return 1
  sudo -n chown ${EU}:staff $P/entry && sudo -n chmod 700 $P/entry || return 1
  sudo -n chown root:wheel $P && sudo -n chmod 755 $P || return 1
  sudo -n chmod 700 $P/data $P/etc $P/run $P/log $P/home || return 1
  sudo -n chmod -R go+rX $P/pkg || return 1
  # 本番と同じ形: socket は mode 666、届く相手は run/ の ACL で入口の user だけに絞る
  sudo -n chmod +a "user:$EU allow list,search" $P/run || return 1

  cat > $S/etest-config.cjs <<'EOF'
const fs = require('fs');
const [prodFile, out, P, uport] = process.argv.slice(2);
const c = JSON.parse(fs.readFileSync(prodFile, 'utf8'));
if (c.policies) throw new Error('本番に policies がある（想定と違う）');
if (!Array.isArray(c.sockets) || c.sockets.length !== 1 || c.sockets[0].principal !== 'r4-remote') throw new Error('本番の sockets の形が想定と違う');
// 変えるのは保存先・socket の path・受け渡し口の port だけ。projects・signing・tls は本番の写し（鍵は作らない）
c.dataDir = P + '/data';
c.sockets[0].path = P + '/run/remote.sock';
c.upload.listen = { host: '127.0.0.1', port: Number(uport) };
c.upload.publicBase = 'https://127.0.0.1:' + uport;
fs.writeFileSync(out, JSON.stringify(c, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log('etest-config: keys=' + Object.keys(c).join(',') + ' sockets=' + JSON.stringify(c.sockets.map(s => [s.principal, s.mode])) + ' listen=127.0.0.1:' + uport + ' projects=' + Object.keys(c.projects).length);
EOF
  sudo -n node $S/etest-config.cjs $PROD/etc/config.json $P/etc/config.json $P $UPORT || { echo '設定を作れない'; return 1; }
  sudo -n chown $U:$U $P/etc/config.json && sudo -n chmod 600 $P/etc/config.json || return 1

  cat > $S/etest-svc.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$SVC</string>
<key>UserName</key><string>$U</string>
<key>SessionCreate</key><true/>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>WorkingDirectory</key><string>$P</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string><key>HOME</key><string>$P/home</string><key>RELEASE_SERVICE_CONFIG</key><string>$P/etc/config.json</string></dict>
<key>StandardOutPath</key><string>$P/log/service.out.log</string>
<key>StandardErrorPath</key><string>$P/log/service.err.log</string>
<key>ProgramArguments</key><array><string>/opt/homebrew/bin/node</string><string>$P/pkg/package/service/dist/release-service.mjs</string></array>
</dict></plist>
EOF
  cat > $S/etest-ent.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$ENT</string>
<key>UserName</key><string>$EU</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>WorkingDirectory</key><string>$P/entry</string>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>/Users/$EU</string><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string><key>RELEASE_SERVICE_SOCKET</key><string>$SOCK</string></dict>
<key>StandardOutPath</key><string>$P/entry/superbash.out.log</string>
<key>StandardErrorPath</key><string>$P/entry/superbash.err.log</string>
<key>ProgramArguments</key><array><string>/opt/homebrew/bin/npx</string><string>-y</string><string>superbash@0.4.2</string><string>--host</string><string>127.0.0.1</string><string>--port</string><string>$EPORT</string><string>--allow-cmd</string><string>release</string><string>file:$P/pkg/$TGZ</string></array>
</dict></plist>
EOF
  plutil -lint $S/etest-svc.plist >/dev/null && plutil -lint $S/etest-ent.plist >/dev/null || { echo 'plist が不正'; return 1; }
  sudo -n install -o root -g wheel -m 644 $S/etest-svc.plist $P/$SVC.plist || return 1
  sudo -n install -o root -g wheel -m 644 $S/etest-ent.plist $P/$ENT.plist || return 1

  sudo -n launchctl bootstrap system $P/$SVC.plist || { echo 'service の bootstrap が失敗'; return 1; }
  local i ok=0
  for i in 1 2 3 4 5 6 7 8 9 10; do sleep 2; if can_connect && [ "$(listening $UPORT)" != 0 ]; then ok=1; break; fi; done
  [ $ok = 1 ] || { echo 'service が起動しない（socket か受け渡し口に届かない）'; status; return 1; }
  echo 'service_ok'
  sudo -n launchctl bootstrap system $P/$ENT.plist || { echo '入口の bootstrap が失敗'; return 1; }
  ok=0
  for i in $(seq 1 90); do sleep 2; if [ "$(listening $EPORT)" != 0 ]; then ok=1; break; fi; done
  [ $ok = 1 ] || { echo '入口が起動しない'; status; return 1; }
  echo "entry_ok initialize_http=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"r10-etest","version":"0"}}}' http://127.0.0.1:$EPORT/mcp)"
  status
}

down() {
  local bad=0 l d dd
  for l in $ENT $SVC; do
    if sudo -n launchctl print system/$l >/dev/null 2>&1; then sudo -n launchctl bootout system/$l || bad=1; fi
  done
  sleep 3
  [ "$(listening $UPORT)" = 0 ] && [ "$(listening $EPORT)" = 0 ] || { echo 'まだ待ち受けが残っている。dir は消さない'; status; return 1; }
  if sudo -n test -d $P/log; then mkdir -p $S/logs && sudo -n sh -c "cat $P/log/service.err.log" > $S/logs/service.err.log 2>/dev/null; sudo -n sh -c "cat $P/entry/superbash.err.log $P/entry/superbash.out.log" > $S/logs/entry.log 2>/dev/null; fi
  # 消すのは固定の 1 つの dir と、その path を参照する npx cache の dir だけ
  [ "$P" = /var/db/superbash-release-r10et ] && sudo -n rm -rf /var/db/superbash-release-r10et || bad=1
  sudo -n test -e $P && bad=1
  for d in $(sudo -n sh -c "grep -l 'superbash-release-r10et' /Users/$EU/.npm/_npx/*/package.json 2>/dev/null"); do
    dd=${d:h}
    if [[ $dd =~ ^/Users/$EU/\.npm/_npx/[0-9a-f]{16}$ ]]; then sudo -n rm -rf $dd && echo "npx_cache_removed=${dd:t}" || bad=1; else echo "npx cache の path が想定と違う。消さない: $dd"; bad=1; fi
  done
  echo "down_bad=$bad"; status; return $bad
}

case "${1:-}" in
  up) up; rc=$?; echo "up_exit=$rc"; exit $rc ;;
  down) down; rc=$?; echo "down_exit=$rc"; exit $rc ;;
  status) status ;;
  *) echo 'usage: r10-etest.sh up | status | down'; exit 2 ;;
esac
