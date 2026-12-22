#!/bin/zsh
# agent-hand/superbash#10: 候補版の一時並行検証（mac200 の上で実行）。本番の service・入口・設定・鍵・証明書は書き換えない。
# 使い方: r10-par.sh up | status | down
# 作る物: /var/db/superbash-release-r10par、launchd の一時 job（plist は /Library/LaunchDaemons に置かない）、
#   LAN の入口 17394（主体 r10-lan: 未登録は zip、写した実製品は verify まで）と 17396（主体 r10-lan-dmg: 未登録の app を dmg）、受け渡し口 8444。
set -u
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
P=/var/db/superbash-release-r10par
PROD=/var/db/superbash-release
S=$HOME/r10-par-stage
LBL=io.agent-hand.release-service-r10par
U=_sbrelease
LAN=192.168.1.200
UPORT=8444
MPORT=17394
MPORT2=17396
SOCK=$P/run/lan.sock
SOCK2=$P/run/dmg.sock
TGZ=$S/superbash-bantou-0.9.0.tgz
ME=$(whoami)

can_connect() { node -e 'const s=require("net").createConnection(process.argv[1]);const t=setTimeout(()=>process.exit(1),3000);s.on("connect",()=>{clearTimeout(t);s.destroy();process.exit(0)});s.on("error",()=>process.exit(1))' $1; }
listening() { sudo -n lsof -nP -iTCP:$1 -sTCP:LISTEN 2>/dev/null | grep -c LISTEN; }

status() {
  echo "--- job"; sudo -n launchctl print system/$LBL 2>/dev/null | grep -E '^\s*(state|pid|username|last exit code) =' | tr -s ' \t' ' ' | tr '\n' ';'; echo
  echo "--- listen"; sudo -n lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E ":($UPORT|$MPORT|$MPORT2) " | awk '{print $1, $3, $9}' | sort -u
  echo "--- dir"; sudo -n ls -la $P $P/run 2>&1 | cut -c1-110
  echo "--- service.err（末尾）"; sudo -n tail -n 8 $P/log/service.err.log 2>/dev/null | sed -E 's#https?://[^ "]+#<url>#g' | cut -c1-300
  echo "--- entry.log（末尾）"; tail -n 4 $S/entry/entry.log $S/entry2/entry.log 2>/dev/null | sed -E 's#https?://[^ "]+#<url>#g' | cut -c1-300
  echo "--- 本番の job と listen（変わっていない事）"; sudo -n launchctl print system/io.agent-hand.release-service 2>/dev/null | grep -E '^\s*(state|pid) =' | tr -s ' \t' ' ' | tr '\n' ';'; echo
  sudo -n lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E ':(8443|7391) ' | awk '{print $1, $3, $9}' | sort -u
}

# 入口を 1 つ起動する: start_entry <dir> <port> <socket>
start_entry() {
  local dir=$1 port=$2 sock=$3 i ok=0
  mkdir -p $dir && chmod 700 $dir
  ( cd $dir && nohup env -i PATH=/opt/homebrew/bin:/usr/bin:/bin HOME=$HOME RELEASE_SERVICE_SOCKET=$sock /opt/homebrew/bin/npx -y superbash@0.4.2 --host $LAN --port $port --allow-cmd release file:$TGZ > entry.log 2>&1 < /dev/null & echo $! > entry.pid )
  for i in $(seq 1 60); do sleep 2; if [ "$(listening $port)" != 0 ]; then ok=1; break; fi; kill -0 $(cat $dir/entry.pid) 2>/dev/null || break; done
  [ $ok = 1 ] || { echo "入口 $port が起動しない"; return 1; }
  echo "entry_ok port=$port initialize_http=$(curl -s -o /dev/null -w '%{http_code}' -m 10 -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"r10-par","version":"0"}}}' http://$LAN:$port/mcp)"
}

up() {
  sudo -n test -e $P && { echo "$P が既にある。何もしない"; return 1; }
  sudo -n launchctl print system/$LBL >/dev/null 2>&1 && { echo 'job が既にある。何もしない'; return 1; }
  [ "$(listening $UPORT)" = 0 ] && [ "$(listening $MPORT)" = 0 ] && [ "$(listening $MPORT2)" = 0 ] || { echo 'port が使われている。何もしない'; return 1; }
  [ -f $S/package/service/dist/release-service.mjs ] && [ -f $TGZ ] || { echo '候補の package か tgz が無い'; return 1; }
  local active
  active=$(cd / && sudo -n -u $U /usr/bin/sqlite3 -readonly $PROD/data/ledger.sqlite "select count(*) from jobs where state not in ('succeeded','failed') or (state='failed' and error_code='interrupted')" 2>&1)
  [ "$active" = 0 ] || { echo "本番に終わっていない job がある、または台帳が読めない（$active）。何もしない" | cut -c1-200; return 1; }

  sudo -n mkdir -p $P/data $P/etc $P/run $P/log $P/home $P/pkg || return 1
  sudo -n cp -R $S/package $P/pkg/package || return 1
  sudo -n chown -R $U:$U $P/data $P/etc $P/run $P/log $P/home $P/pkg || return 1
  sudo -n chown root:wheel $P && sudo -n chmod 755 $P || return 1
  sudo -n chmod 700 $P/data $P/etc $P/run $P/log $P/home || return 1
  sudo -n chmod -R go+rX $P/pkg || return 1
  # socket は mode 666。届く相手は run/ の ACL で入口の user だけに絞る（本番と同じ形）
  sudo -n chmod +a "user:$ME allow search" $P/run || return 1

  cat > $S/par-config.cjs <<'EOF'
const fs = require('fs');
const [prodFile, out, P, lan, uport] = process.argv.slice(2);
const c = JSON.parse(fs.readFileSync(prodFile, 'utf8'));
const ref = c.projects['bantou-desktop'].signing; // 既存の登録と同じ方式・同じ証明書の指紋を写す（鍵は作らない）
if (ref.method !== 'self-signed' || !ref.certSha1 || !ref.certSha256 || !c.signing || !c.upload.tls) throw new Error('本番の登録の形が想定と違う');
const signing = { method: 'self-signed', certSha1: ref.certSha1, certSha256: ref.certSha256, runtime: true };
// 実製品の登録は本番から写す。権限は r10-lan の upload・verify だけ（publish は無い）。配布の設定は写さない。
const product = (id) => {
  if (!c.projects[id]) throw new Error('本番に登録が無い: ' + id);
  const p = JSON.parse(JSON.stringify(c.projects[id]));
  delete p.distribution;
  p.grants = { 'r10-lan': ['upload', 'verify'] };
  return p;
};
const cfg = {
  dataDir: P + '/data',
  sockets: [
    { path: P + '/run/lan.sock', principal: 'r10-lan', mode: '666' },
    { path: P + '/run/dmg.sock', principal: 'r10-lan-dmg', mode: '666' },
  ],
  upload: { listen: { host: lan, port: Number(uport) }, publicBase: `https://${lan}:${uport}`, tls: c.upload.tls, ttlSeconds: 1800 },
  signing: c.signing,
  policies: {
    'r10-lan': { kinds: ['cli-archive', 'app-archive'], maxBytes: 52428800, arch: ['arm64'], signing },
    'r10-lan-dmg': { kinds: ['app-archive'], maxBytes: 104857600, arch: ['arm64'], signing, output: { format: 'dmg' } },
  },
  projects: { 'bantou-desktop': product('bantou-desktop'), 'jai-tui': product('jai-tui') },
};
fs.writeFileSync(out, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const brief = (p) => JSON.stringify({ kinds: p.kinds, maxBytes: p.maxBytes, arch: p.arch ?? null, format: p.output?.format ?? 'zip', apps: p.output?.apps ?? null, updater: !!p.output?.updater, grants: p.grants });
console.log('par-config: sockets=r10-lan,r10-lan-dmg policies=r10-lan,r10-lan-dmg listen=' + lan + ':' + uport + ' method=' + ref.method);
for (const id of Object.keys(cfg.projects)) console.log('par-config: project ' + id + ' ' + brief(cfg.projects[id]));
EOF
  sudo -n node $S/par-config.cjs $PROD/etc/config.json $P/etc/config.json $P $LAN $UPORT || { echo '設定を作れない'; return 1; }
  sudo -n chown $U:$U $P/etc/config.json && sudo -n chmod 600 $P/etc/config.json || return 1

  cat > $S/par.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LBL</string>
<key>UserName</key><string>$U</string>
<key>SessionCreate</key><true/>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
<key>WorkingDirectory</key><string>$P</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string><key>HOME</key><string>$P/home</string><key>RELEASE_SERVICE_CONFIG</key><string>$P/etc/config.json</string></dict>
<key>StandardOutPath</key><string>$P/log/service.out.log</string>
<key>StandardErrorPath</key><string>$P/log/service.err.log</string>
<key>ProgramArguments</key><array><string>/opt/homebrew/bin/node</string><string>$P/pkg/package/service/dist/release-service.mjs</string></array>
</dict></plist>
EOF
  plutil -lint $S/par.plist >/dev/null || { echo 'plist が不正'; return 1; }
  sudo -n install -o root -g wheel -m 644 $S/par.plist $P/$LBL.plist || return 1
  sudo -n launchctl bootstrap system $P/$LBL.plist || { echo 'bootstrap が失敗'; return 1; }
  local i ok=0
  for i in 1 2 3 4 5 6 7 8 9 10; do sleep 2; if can_connect $SOCK && can_connect $SOCK2 && [ "$(listening $UPORT)" != 0 ]; then ok=1; break; fi; done
  [ $ok = 1 ] || { echo 'service が起動しない（socket か受け渡し口に届かない）'; status; return 1; }
  echo "service_ok（入口の user $ME から両方の socket へ接続できた）"

  start_entry $S/entry $MPORT $SOCK || { status; return 1; }
  start_entry $S/entry2 $MPORT2 $SOCK2 || { status; return 1; }
  status
}

down() {
  local bad=0
  pkill -u $ME -f -- "--port $MPORT --allow-cmd release" 2>/dev/null
  pkill -u $ME -f -- "--port $MPORT2 --allow-cmd release" 2>/dev/null
  sleep 1
  if sudo -n launchctl print system/$LBL >/dev/null 2>&1; then sudo -n launchctl bootout system/$LBL || bad=1; sleep 2; fi
  [ "$(listening $UPORT)" = 0 ] && [ "$(listening $MPORT)" = 0 ] && [ "$(listening $MPORT2)" = 0 ] || { echo 'まだ待ち受けが残っている。dir は消さない'; status; return 1; }
  if sudo -n test -d $P/log; then mkdir -p $S/logs && sudo -n sh -c "cat $P/log/service.err.log" > $S/logs/service.err.log 2>/dev/null; fi
  # 消すのは固定の 1 つの dir だけ
  [ "$P" = /var/db/superbash-release-r10par ] && sudo -n rm -rf /var/db/superbash-release-r10par || bad=1
  sudo -n test -e $P && bad=1
  echo "down_bad=$bad"; status; return $bad
}

case "${1:-}" in
  up) up; rc=$?; echo "up_exit=$rc"; exit $rc ;;
  down) down; rc=$?; echo "down_exit=$rc"; exit $rc ;;
  status) status ;;
  *) echo 'usage: r10-par.sh up | status | down'; exit 2 ;;
esac
