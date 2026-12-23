#!/bin/zsh
# SB-D 1.1: mac200 の上で実行する読み取り専用の棚卸し（変更コマンドなし・秘密値は出さない）。
# 使い方（手元から）: ssh -o BatchMode=yes -o ConnectTimeout=10 mac200 'zsh -s' < ops/sb-d/inventory.sh
# 出力は key=value と「## 節見出し」。Env の値は PATH/HOME/RELEASE_SERVICE_SOCKET/RELEASE_SERVICE_CONFIG 以外 <masked>。
# 鍵・keychain・config.json の中身は読まない（存在・持ち主・mode・サイズ・sha256 先頭 16 桁だけ）。
set -u
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
ROOT=/var/db/superbash-release
BAK=/var/db/superbash-release.r20-backup
ENT=io.agent-hand.superbash-release
SVC=io.agent-hand.release-service
KLABEL=io.agent-hand.superbash-bantou
PORTS=(7391 17391 17392 17393 8443)

sec() { print; print "## $1"; }
kv() { print -r -- "$1=$2"; }
sha16() { sudo -n shasum -a 256 "$1" 2>/dev/null | cut -c1-16; }
st() { sudo -n stat -f 'path=%N owner=%Su:%Sg mode=%Lp size=%z mtime=%Sm' -t '%Y-%m-%d %H:%M:%S' "$1" 2>&1; }
stf() { # stat + sha16（file のみ）
  if sudo -n test -f "$1"; then print -r -- "$(st "$1") sha16=$(sha16 "$1")"; else st "$1"; fi
}
pj() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log("  name="+j.name+" version="+j.version)}catch(e){console.log("  parse_error")}})'; }
lockdump() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);for(const [k,v] of Object.entries(j.packages||{})){if(/superbash/.test(k)||/superbash/.test(v.resolved||""))console.log("  lock "+(k||"(root)")+" version="+v.version+" resolved="+(v.resolved||"").replace(/\?.*/,"")+" integrity="+(v.integrity||""))}}catch(e){console.log("  parse_error")}})'; }
plist_dump() { # <plist> [summary]
  local p=$1 mode=${2:-full}
  stf $p
  sudo -n cat $p | plutil -convert json -o - - 2>/dev/null | MODE=$mode node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);const e=j.EnvironmentVariables||{};
console.log("Label="+j.Label);console.log("UserName="+(j.UserName||"(none)"));console.log("KeepAlive="+JSON.stringify(j.KeepAlive));console.log("RunAtLoad="+j.RunAtLoad);
const a=j.ProgramArguments||[];
if(process.env.MODE==="summary"){console.log("ProgramArguments.count="+a.length);console.log("ProgramArguments[0..1]="+JSON.stringify(a.slice(0,2)));console.log("ProgramArguments.flags="+JSON.stringify(a.slice(2).filter(x=>/^--?[a-z-]+$/i.test(x))))}
else console.log("ProgramArguments="+JSON.stringify(a));
for(const k of Object.keys(e)){const open=["PATH","HOME","RELEASE_SERVICE_SOCKET","RELEASE_SERVICE_CONFIG"].includes(k);console.log("env."+k+"="+(open?e[k]:"<masked>"))}
for(const k of ["StandardOutPath","StandardErrorPath","WorkingDirectory"]) if(j[k]) console.log(k+"="+j[k]);
}catch(x){console.log("plist_parse_error")}})'
}

sec meta
kv date "$(date '+%Y-%m-%d %H:%M:%S %Z')"
kv hostname "$(hostname)"
kv macos "$(sw_vers -productVersion)"
kv uptime "$(uptime | sed 's/^ *//')"
kv run_as "$(id -un) uid=$(id -u)"
kv lan_ip "$(ifconfig | awk '/^[a-z]/{i=$1} /inet (192\.168|10)\./{printf "%s:%s ", i, $2}')"
kv node "$(node -v)"
kv npm "$(npm -v)"
kv npx "$(npx -v)"
kv npm_registry "$(npm config get registry)"
KUID=$(id -u koube)
kv koube_uid $KUID
kv console_user "$(stat -f %Su /dev/console)"

sec launchd_system_jobs
for l in $ENT $SVC jp.grrow.vault-mcp-relay; do
  print -r -- "-- $l"
  if [ $l = jp.grrow.vault-mcp-relay ]; then plist_dump /Library/LaunchDaemons/$l.plist summary; else plist_dump /Library/LaunchDaemons/$l.plist; fi
  sudo -n launchctl print system/$l 2>&1 | grep -E '^\s*(state|pid|username|path|runs|last exit code|domain|type|program) =' | tr -s ' \t' ' ' | sed 's/^/  launchctl: /'
done
print -r -- "-- /Library/LaunchDaemons (agent-hand|superbash|relay|grrow|vault)"
ls -la /Library/LaunchDaemons | grep -i -E 'agent-hand|superbash|relay|grrow|vault'
print -r -- "-- /Library/LaunchAgents"
ls -la /Library/LaunchAgents 2>&1 | grep -i -E 'agent-hand|superbash|relay|grrow|vault'

sec launchd_koube_agents
sudo -n ls -la /Users/koube/Library/LaunchAgents 2>&1 | grep -i -E 'agent-hand|superbash|relay|grrow|vault|total'
plist_dump /Users/koube/Library/LaunchAgents/$KLABEL.plist
sudo -n launchctl print gui/$KUID/$KLABEL 2>&1 | grep -E '^\s*(state|pid|path|runs|last exit code|domain|type|program) =|Could not find' | tr -s ' \t' ' ' | sed 's/^/  launchctl: /'
print -r -- "-- backup plists (koube LaunchAgents *.backup*)"
sudo -n find /Users/koube/Library/LaunchAgents -maxdepth 1 -name '*backup*' 2>/dev/null | while read f; do stf "$f"; done
print -r -- "-- gui/$KUID services with superbash/agent-hand"
sudo -n launchctl print gui/$KUID 2>&1 | grep -i -E 'superbash|agent-hand' | tr -s ' \t' ' ' | head -20

sec listeners_and_origin
for port in $PORTS; do
  print -r -- "-- port $port"
  sudo -n lsof -nP -iTCP:$port -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print "listen cmd="$1" pid="$2" user="$3" addr="$9}' | sort -u
  for p in $(sudo -n lsof -nP -iTCP:$port -sTCP:LISTEN -t 2>/dev/null | sort -u); do
    ps -o pid=,ppid=,user=,uid=,lstart=,command= -p $p | cut -c1-420 | sed 's/^/  ps: /'
    pp=$(ps -o ppid= -p $p | tr -d ' ')
    print "  launchd_system_list_match: $(sudo -n launchctl list 2>/dev/null | awk -v a=$p -v b=$pp '$1==a||$1==b{print $1":"$3}' | tr '\n' ' ')"
    print "  launchd_gui_match: $(sudo -n launchctl print gui/$KUID 2>/dev/null | awk -v a=$p -v b=$pp '$1==a||$1==b{print $1":"$3}' | tr '\n' ' ')"
    ar=$(ps -o command= -p $p)
    print -r -- "  allow_cmd=$(print -r -- "$ar" | grep -o -- '--allow-cmd [a-z-]*' | tr '\n' ' ')"
  done
  est=$(sudo -n lsof -nP -iTCP:$port -sTCP:ESTABLISHED 2>/dev/null | awk 'NR>1{print $9}')
  kv established_lines "$(print -r -- "$est" | grep -c .)"
  print -r -- "$est" | grep -- '->' | sed -E 's/.*->([0-9a-fA-F.:]+):[0-9]+.*/\1/' | awk -F. 'NF==4{print $1"."$2"."$3".0/24"}' | sort | uniq -c | sed 's/^/  peer24: /'
done
print -r -- "-- all LISTEN by superbash/ssh/relay-like (addr only)"
sudo -n lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1 && ($1 ~ /superbash|ssh|relay|socat|nc/){print $1, $2, $3, $9}' | sort -u
print -r -- "-- relay/forward/proxy-like processes"
ps -axo pid=,ppid=,user=,lstart=,command= | grep -E 'relay|socat|ssh .*-[LRD] |pfctl|haproxy|nginx|caddy' | grep -v grep | cut -c1-260
print -r -- "-- pf (rules summary only)"
sudo -n pfctl -s info 2>&1 | head -2
sudo -n pfctl -s rules 2>&1 | head -5
sudo -n pfctl -s nat 2>&1 | head -5
print -r -- "-- all superbash processes"
ps -axo pid=,ppid=,user=,lstart=,command= | grep -E '[s]uperbash' | cut -c1-330

sec versions
print -r -- "-- npx caches"
for base in /Users/test/.npm/_npx /Users/koube/.npm/_npx /Users/claude-cli/.npm/_npx /var/root/.npm/_npx; do
  sudo -n test -d $base || { kv absent $base; continue; }
  sudo -n find $base -maxdepth 1 -mindepth 1 | while read d; do
    print -r -- "- cache $d"; st $d | sed 's/^/  /'
    for pk in superbash superbash-darwin-arm64; do
      f=$d/node_modules/$pk/package.json
      if sudo -n test -f $f; then print "  $pk:"; sudo -n cat $f | pj; else print "  $pk: (none)"; fi
    done
    for lf in $d/package-lock.json $d/node_modules/.package-lock.json; do
      if sudo -n test -f $lf; then print "  ${lf:t}:"; sudo -n cat $lf | lockdump; fi
    done
    sudo -n test -f $d/package.json && print "  cache package.json: $(sudo -n cat $d/package.json | tr -d '\n ' | cut -c1-200)"
  done
done
print -r -- "-- npm _cacache size"
sudo -n du -sh /Users/test/.npm/_cacache 2>&1 | sed 's/^/  /'
print -r -- "-- koube deployments"
DD=/Users/koube/.local/share/superbash/deployments
sudo -n ls -la $DD 2>&1 | sed 's/^/  /'
sudo -n find $DD -maxdepth 1 -mindepth 1 -type d 2>/dev/null | while read d; do
  print -r -- "- deployment $d"; sudo -n ls -la $d | sed 's/^/  /'
  sudo -n test -f $d/superbash && stf $d/superbash | sed 's/^/  /'
  [ -f /dev/null ] || true
  sudo -n test -f $d/toolset/package.json && { print "  toolset/package.json:"; sudo -n cat $d/toolset/package.json | pj; }
  sudo -n find $d/toolset -maxdepth 2 -path '*/.manifest/*.json' 2>/dev/null | while read m; do print "  manifest ${m#$d/}: $(sudo -n cat $m | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log("name="+j.name+" version="+j.version)}catch(e){console.log("no name/version")}})')"; done
done
print -r -- "-- toolset paths of running superbash (from ps)"
for p in $(pgrep -f 'superbash' 2>/dev/null); do
  ar=$(ps -o command= -p $p 2>/dev/null)
  ts=$(print -r -- "$ar" | tr ' ' '\n' | grep -E '/toolset$' | head -1)
  [ -n "$ts" ] || continue
  print "  pid=$p toolset=$ts"
  sudo -n test -f $ts/package.json && sudo -n cat $ts/package.json | pj
  sudo -n find $ts -maxdepth 2 -path '*/.manifest/*.json' 2>/dev/null | head -3 | while read m; do print "  manifest ${m#$ts/}: $(sudo -n cat $m | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log("name="+j.name+" version="+j.version)}catch(e){console.log("no name/version")}})')"; done
done
print -r -- "-- release package (served by file: tgz)"
stf $ROOT/pkg/superbash-bantou-0.9.0.tgz
sudo -n test -f $ROOT/pkg/package/package.json && { print "  pkg/package/package.json:"; sudo -n cat $ROOT/pkg/package/package.json | pj; }
sudo -n tar -xzOf $ROOT/pkg/superbash-bantou-0.9.0.tgz package/package.json 2>/dev/null | pj | sed 's/^/  tgz: /'

sec ledger
sudo -n ls -la $ROOT 2>&1 | sed 's/^/  /'
for sub in data etc run log pkg entry; do print -r -- "-- $ROOT/$sub"; sudo -n ls -la $ROOT/$sub 2>&1 | sed 's/^/  /'; done
for f in $ROOT/data/ledger.sqlite $ROOT/data/ledger.sqlite-wal $ROOT/data/ledger.sqlite-shm; do sudo -n test -e $f && stf $f; done
L=$ROOT/data/ledger.sqlite
q() { (cd / && sudo -n -u _sbrelease /usr/bin/sqlite3 -readonly $L "$1" 2>&1); }
print -r -- "-- tables (name:rows)"
for t in $(q "select name from sqlite_master where type='table'"); do print "  $t:$(q "select count(*) from $t")"; done
print -r -- "-- jobs columns"; q "select group_concat(name,',') from pragma_table_info('jobs')" | sed 's/^/  /'
print -r -- "-- jobs principal|state|count"; q "select principal,state,count(*) from jobs group by 1,2 order by 1,2" | sed 's/^/  /'
print -r -- "-- jobs by product count (names withheld) "; q "select count(distinct project) from jobs" 2>&1 | sed 's/^/  distinct_projects=/'
print -r -- "-- latest update"; q "select max(updated_at) from jobs" 2>&1 | sed 's/^/  max_updated_at=/'
kv unfinished_jobs "$(q "select count(*) from jobs where state not in ('succeeded','failed') or (state='failed' and error_code='interrupted')")"

sec signing_keys_presence_only
for p in $ROOT/etc/signing $ROOT/etc/updater $ROOT/etc/signing.synthetic /usr/local/libexec/superbash-release; do
  print -r -- "-- $p"; st $p | sed 's/^/  /'
  sudo -n ls -la $p 2>&1 | sed 's/^/  /'
  sudo -n find $p -maxdepth 1 -type f 2>/dev/null | while read f; do print "  file $(st $f)"; done
done
print -r -- "-- config / tls presence"
for f in $ROOT/etc/config.json; do stf $f; done
sudo -n ls -la $ROOT/etc 2>&1 | grep -i -E 'tls|cert|key|pem' | sed 's/^/  /'

sec rollback_materials
print -r -- "-- pkg/etc/run *pre-* and *.restored-*"
sudo -n find $ROOT/pkg $ROOT/etc $ROOT/run -maxdepth 1 \( -name '*pre-*' -o -name '*.restored-*' \) 2>/dev/null | sort | while read f; do stf "$f"; done
print -r -- "-- $BAK"
sudo -n ls -la $BAK 2>&1 | sed 's/^/  /'
sudo -n find $BAK -maxdepth 2 -type f 2>/dev/null | sort | while read f; do stf "$f"; done
print -r -- "-- plist backups under etc (entry.plist.*)"
sudo -n find $ROOT/etc -maxdepth 1 -name 'entry.plist*' 2>/dev/null | while read f; do stf $f; done
print -r -- "-- run/ ACL"
sudo -n ls -led $ROOT/run | sed 's/^/  /'; sudo -n ls -le $ROOT/run | tail -n +2 | sed 's/^/  /'
print -r -- "-- operator stage dirs (names only)"
for sd in ~/r10-sock-stage ~/r4-stage ~/r10-entry-stage ~/r10-etest-stage ~/r10-par-stage; do print "  $sd"; ls -la $sd 2>&1 | head -40 | sed 's/^/    /'; done
print -r -- "-- r10-sock.sh status (existing read-only subcommand)"
if [ -x ~/r10-sock-stage/r10-sock.sh ] || [ -f ~/r10-sock-stage/r10-sock.sh ]; then zsh ~/r10-sock-stage/r10-sock.sh status 2>&1 | cut -c1-300 | sed 's/^/  /'; else print "  r10-sock.sh not found"; fi

sec logs_and_load
sudo -n find $ROOT -maxdepth 3 -name '*.log' 2>/dev/null | sort | while read f; do
  print -r -- "- $f"; st $f | sed 's/^/  /'
  kv "  lines" "$(sudo -n cat $f 2>/dev/null | wc -l | tr -d ' ')"
  kv "  error_like_lines" "$(sudo -n grep -c -i -E 'error|fail|exception|fatal' $f 2>/dev/null)"
  kv "  last_line_head" "$(sudo -n tail -1 $f 2>/dev/null | cut -c1-40 | sed -E 's/[A-Za-z0-9_\/+=-]{24,}/<masked>/g')"
done
print -r -- "-- entry stderr/stdout paths from plist"
for f in /var/log/system.log; do :; done
print -r -- "-- client processes with 7391 / 1739x in argv (user count)"
ps -axo user=,command= | grep -E '(^|[^0-9])(7391|1739[0-9])([^0-9]|$)' | grep -v grep | awk '{print $1}' | sort | uniq -c | sed 's/^/  /'
print -r -- "-- same, by process name"
ps -axo user=,command= | grep -E '(^|[^0-9])(7391|1739[0-9])([^0-9]|$)' | grep -v grep | awk '{n=$2; sub(".*/","",n); print $1" "n}' | sort | uniq -c | sed 's/^/  /'
kv total_argv_matches "$(ps -axo command= | grep -E '(^|[^0-9])(7391|1739[0-9])([^0-9]|$)' | grep -v grep | wc -l | tr -d ' ')"

print
print inventory_exit=0
