#!/bin/bash
# SB-B の下調べ: gui domain の一時 job で、launchd の socket activation → release-activate → worker（要求時起動・idle で終了・再起動）を見る。
# 合成の設定と一時 dir だけを使う。終わりに bootout して消す。既存の配備・鍵・台帳には触れない。
set -u
WT="$1"
ACT="$2"
NODE="$(node -p process.execPath)"
D="$(mktemp -d /tmp/sbb-XXXXXX)"
LABEL="test.sbb.worker.$$"
DOMAIN="gui/$(id -u)"
cleanup() { launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null; sleep 1; rm -rf "$D"; }
trap cleanup EXIT
cat > "$D/config.json" <<EOF
{"dataDir":"$D/data","activation":{"mode":"launchd","idleGraceSeconds":2},"sockets":[{"path":"$D/a.sock","principal":"alice","mode":"600"}],"upload":{"listen":{"host":"127.0.0.1","port":0},"publicBase":"https://upload.example.invalid","ttlSeconds":600},"projects":{"demo":{"kinds":["cli-archive"],"maxBytes":1048576,"signing":{"method":"adhoc"},"grants":{"alice":["upload","verify"]},"distribution":{"channel":"verification","visibility":"private"}}}}
EOF
chmod 600 "$D/config.json"
cat > "$D/job.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LABEL</string>
<key>ProgramArguments</key><array><string>$ACT</string><string>$NODE</string><string>$WT/service/src/main.ts</string></array>
<key>EnvironmentVariables</key><dict><key>RELEASE_SERVICE_CONFIG</key><string>$D/config.json</string><key>RELEASE_SERVICE_IDLE_GRACE_MS</key><string>2000</string><key>PATH</key><string>/usr/bin:/bin</string></dict>
<key>Sockets</key><dict><key>release</key><dict><key>SockPathName</key><string>$D/a.sock</string><key>SockPathMode</key><integer>384</integer></dict></dict>
<key>StandardErrorPath</key><string>$D/err.log</string>
<key>StandardOutPath</key><string>$D/out.log</string>
</dict></plist>
EOF
state() { launchctl print "$DOMAIN/$LABEL" 2>&1 | grep -E '^\s*(state|pid|runs|last exit code) =' | tr -s '\t ' ' ' | tr '\n' ';'; echo; }
ask() { node -e "const c=require('net').createConnection({path:process.argv[1]});const t=Date.now();let b='';c.on('connect',()=>c.write(JSON.stringify({v:1,op:'status',args:{job_id:'job_00000000000000000000000000'}})+'\n'));c.on('data',d=>b+=d);c.on('close',()=>console.log('reply',Date.now()-t+'ms',b.trim()));c.on('error',e=>console.log('error',e.code));c.setTimeout(30000,()=>{console.log('timeout');c.destroy()})" "$D/a.sock"; }
echo "== bootstrap"; launchctl bootstrap "$DOMAIN" "$D/job.plist"; echo "rc=$?"
ls -l "$D/a.sock"
echo "== 待機（要求の前）"; state
echo "== 1 回目の要求"; ask; state
echo "== 同時に 3 つ"; ask & ask & ask & wait; state
echo "== idle を待つ（${GAP:-5} 秒）"; sleep "${GAP:-5}"; state
echo "== 2 回目の要求（再起動）"; ask; state
sleep 5; echo "== 再び idle"; state
echo "== err.log"; cat "$D/err.log" 2>/dev/null | grep -v -e MODULE_TYPELESS -e Reparsing -e 'eliminate this' -e trace-warnings
echo "== data"; ls -la "$D/data" 2>/dev/null
