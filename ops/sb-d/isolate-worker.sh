#!/bin/zsh
# SB-D 2: 必要時起動の署名 worker の隔離試験（mac200 の上で実行）。契約 docs/on-demand-signing.md 2・3 章の形で、
# 本番とは別の dir・別の label・loopback の別 port に、launchd の socket activation の worker と入口を 1 組だけ立てる。
# 本番の service・入口・plist・設定・鍵・台帳・npx cache は読むだけで、変えない。logout・再起動はしない。
# 使い方:
#   isolate-worker.sh render --commit <40 桁> [--idle 秒] [--config <元の設定>] --out <dir>   plist と設定を作るだけ（launchd に触れない）
#   isolate-worker.sh up --commit <40 桁> --tgz <固定版の tgz> --tgz-sha256 <64 桁> [--idle 秒] [--with-ledger]
#   isolate-worker.sh status | poke | watch-idle [--max 秒] | down
# 作る物: $P（既定 /var/db/superbash-release-sbdiso）、launchd の一時 job 2 個（plist は /Library/LaunchDaemons に置かない）、
#         入口 127.0.0.1:17398、受け渡し口 127.0.0.1:8447。入口の npm cache は $P/entry/npm-cache（空から。down で $P ごと消える）。
# --tgz は、isolate-fetch.sh が正規の経路（git+https の commit 完全 ID）から取得して照合した pack。手元で作った tgz は使わない。
# --with-ledger: 本番の台帳を読み取り専用で開き、sqlite の .backup で写す（旧 job の status の確認用。成果物の file は写さない）。
# worker の起動（契約 2 章）: ProgramArguments は起動元 release-activate・node・release-service.mjs の 3 つ。Sockets の名前は release の 1 つで、中に sockets[] の socket を並べる。
# 起動元は実行する物が symlink でなく、持ち主が root か自分である事を求める。Homebrew の node は symlink で持ち主も別の user なので、
# node の実体の写しと、固定版の package の source から build した起動元を、root:wheel・755 で $P/libexec へ置く。
# 本番の plist との違い: worker の環境変数は契約どおり RELEASE_SERVICE_CONFIG だけ。RunAtLoad・KeepAlive は付けない。
# 試験用: SBD_PROD・SBD_ISO・SBD_STAGE・SBD_NOSUDO=1（手元の偽 root で render だけに使う）。
set -u
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
UH=/Users
PROD=${SBD_PROD:-/var/db/superbash-release}
P=${SBD_ISO:-/var/db/superbash-release-sbdiso}
STAGE=${SBD_STAGE:-$HOME/sbd-iso-stage}
SVC=io.agent-hand.release-service-sbdiso
ENT=io.agent-hand.superbash-release-sbdiso
U=_sbrelease
EU=test
EPRIN=r10-sign
UPORT=8447
EPORT=17398
NODE=/opt/homebrew/bin/node
REPO=git+https://github.com/agent-hand/superbash-bantou.git
if [ -n "${SBD_NOSUDO:-}" ]; then S=(); else S=(sudo -n); fi

bad() { echo "usage error: $1" >&2; exit 2; }
CMD=${1:-}; [ $# -gt 0 ] && shift
COMMIT=''; TGZ=''; TSHA=''; IDLE=60; LEDGER=0; MAXW=300; OUT=''; CFGSRC=$PROD/etc/config.json
while [ $# -gt 0 ]; do
  case $1 in
    --commit) COMMIT=${2:-}; shift 2 ;;
    --tgz) TGZ=${2:-}; shift 2 ;;
    --tgz-sha256) TSHA=${2:-}; shift 2 ;;
    --idle) IDLE=${2:-}; shift 2 ;;
    --max) MAXW=${2:-}; shift 2 ;;
    --out) OUT=${2:-}; shift 2 ;;
    --config) CFGSRC=${2:-}; shift 2 ;;
    --with-ledger) LEDGER=1; shift ;;
    *) bad "知らない引数 $1" ;;
  esac
done
[[ $IDLE =~ '^[1-9][0-9]{0,4}$' ]] || bad '--idle は正の整数'
[[ $MAXW =~ '^[1-9][0-9]{0,4}$' ]] || bad '--max は正の整数'
[[ ${P:t} == superbash-release-sbdiso && $P == /* ]] || bad '隔離の dir の名前が違う'
[[ $P != $PROD && $P != $PROD/* ]] || bad '隔離の dir が本番と重なる'
need_commit() { [[ $COMMIT =~ '^[0-9a-f]{40}$' ]] || bad '--commit は commit の完全な ID（40 桁）'; }

listening() { $S lsof -nP -iTCP:$1 -sTCP:LISTEN 2>/dev/null | grep -c LISTEN; }
jobpid() { $S launchctl print system/$1 2>/dev/null | awk '$1=="pid"{print $3; exit}'; }
prod_line() {
  local l
  for l in io.agent-hand.release-service io.agent-hand.superbash-release; do echo "prod $l pid=$(jobpid $l)"; done
  echo "prod_config_sha16=$($S shasum -a 256 $PROD/etc/config.json 2>/dev/null | cut -c1-16) prod_ledger_bytes=$($S stat -f %z $PROD/data/ledger.sqlite 2>/dev/null)"
}

render() { # <設定の元> <設定の出力> <plist の出力 dir>
  local src=$1 cfgout=$2 out=$3 name spath smode socks='' esock=''
  mkdir -p $out || return 1
  cat > $out/iso-config.cjs <<'EOF'
const fs = require('fs');
const path = require('path');
const [src, out, P, uport, idle] = process.argv.slice(2);
const c = JSON.parse(fs.readFileSync(src, 'utf8'));
if (!Array.isArray(c.sockets) || c.sockets.length === 0) throw new Error('sockets が無い');
if (c.activation) throw new Error('元の設定に activation が既にある（想定と違う）');
// 変えるのは保存先・socket の path・受け渡し口の住所・activation だけ。projects・policies・signing・tls は元の写し（鍵は作らない）
c.dataDir = P + '/data';
const lines = [];
c.sockets = c.sockets.map((s, i) => {
  const name = s.principal ?? 'sock' + i;
  const p = P + '/run/' + path.basename(s.path);
  const mode = Number.parseInt(String(s.mode === undefined ? '600' : s.mode), 8);
  if (!/^[A-Za-z0-9._-]+$/.test(name) || /[<>&\s]/.test(p) || !(mode >= 0 && mode <= 0o777)) throw new Error('sockets[' + i + '] の形');
  lines.push([name, p, mode].join(' '));
  return { ...s, path: p };
});
if (c.upload && typeof c.upload === 'object') {
  c.upload.listen = { host: '127.0.0.1', port: Number(uport) };
  c.upload.publicBase = 'https://127.0.0.1:' + uport;
}
c.activation = { mode: 'launchd', idleGraceSeconds: Number(idle) };
fs.writeFileSync(out, JSON.stringify(c, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log(lines.join('\n'));
EOF
  $S $NODE $out/iso-config.cjs $src $cfgout $P $UPORT $IDLE > $out/sockets.txt || { echo '設定を作れない'; return 1; }
  while read -r name spath smode; do
    [ -n "$name" ] || continue
    socks+="<dict><key>SockPathName</key><string>$spath</string><key>SockPathMode</key><integer>$smode</integer></dict>"
    [ "$name" = "$EPRIN" ] && esock=$spath
  done < $out/sockets.txt
  [ -n "$socks" ] && [ -n "$esock" ] || { echo "socket が無いか、入口の主体 $EPRIN の socket が無い"; return 1; }
  cat > $out/$SVC.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$SVC</string>
<key>UserName</key><string>$U</string>
<key>SessionCreate</key><true/>
<key>WorkingDirectory</key><string>$P</string>
<key>EnvironmentVariables</key><dict><key>RELEASE_SERVICE_CONFIG</key><string>$P/etc/config.json</string></dict>
<key>StandardOutPath</key><string>$P/log/service.out.log</string>
<key>StandardErrorPath</key><string>$P/log/service.err.log</string>
<key>ProgramArguments</key><array><string>$P/libexec/release-activate</string><string>$P/libexec/node</string><string>$P/pkg/package/service/dist/release-service.mjs</string></array>
<key>Sockets</key><dict><key>release</key><array>$socks</array></dict>
</dict></plist>
EOF
  cat > $out/$ENT.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$ENT</string>
<key>UserName</key><string>$EU</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>WorkingDirectory</key><string>$P/entry</string>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>$UH/$EU</string><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string><key>RELEASE_SERVICE_SOCKET</key><string>$esock</string><key>npm_config_cache</key><string>$P/entry/npm-cache</string></dict>
<key>StandardOutPath</key><string>$P/entry/superbash.out.log</string>
<key>StandardErrorPath</key><string>$P/entry/superbash.err.log</string>
<key>ProgramArguments</key><array><string>/opt/homebrew/bin/npx</string><string>-y</string><string>superbash@0.4.2</string><string>--host</string><string>127.0.0.1</string><string>--port</string><string>$EPORT</string><string>--allow-cmd</string><string>release</string><string>$REPO#$COMMIT</string></array>
</dict></plist>
EOF
  plutil -lint $out/$SVC.plist >/dev/null && plutil -lint $out/$ENT.plist >/dev/null || { echo 'plist が不正'; return 1; }
  echo "render_ok sockets=$(wc -l < $out/sockets.txt | tr -d ' ') entry_socket=${esock:t} idle=$IDLE commit=$COMMIT"
}

status() {
  local l
  for l in $SVC $ENT; do echo "iso $l loaded=$($S launchctl print system/$l >/dev/null 2>&1 && echo yes || echo no) pid=$(jobpid $l)"; done
  echo "iso listen: entry_$EPORT=$(listening $EPORT) upload_$UPORT=$(listening $UPORT)"
  $S test -d $P && { echo '--- run'; $S ls -la $P/run 2>&1 | cut -c1-120; echo '--- service.err（末尾）'; $S tail -n 6 $P/log/service.err.log 2>/dev/null | sed -E 's#https?://[^ "]+#<url>#g' | cut -c1-300; }
  echo '--- 本番（変わっていない事）'; prod_line
}

up() {
  need_commit
  [[ $TSHA =~ '^[0-9a-f]{64}$' ]] || bad '--tgz-sha256 は 64 桁'
  [ -f "$TGZ" ] || bad '--tgz が無い'
  [ "$(shasum -a 256 $TGZ | cut -d' ' -f1)" = "$TSHA" ] || { echo 'tgz の sha256 が期待と違う。何もしない'; return 1; }
  $S test -e $P && { echo "$P が既にある。何もしない"; return 1; }
  local l i ok
  for l in $SVC $ENT; do $S launchctl print system/$l >/dev/null 2>&1 && { echo "job $l が既にある。何もしない"; return 1; }; done
  [ "$(listening $UPORT)" = 0 ] && [ "$(listening $EPORT)" = 0 ] || { echo 'port が使われている。何もしない'; return 1; }
  echo '--- 本番（前）'; prod_line
  $S mkdir -p $P/data $P/etc $P/run $P/log $P/home $P/pkg $P/entry || return 1
  $S tar xzf $TGZ -C $P/pkg || return 1
  $S test -f $P/pkg/package/service/dist/release-service.mjs || { echo 'tgz に worker の entry が無い'; return 1; }
  $S chown -R root:wheel $P/pkg && $S chmod -R go+rX,go-w $P/pkg || return 1
  # 起動元と node を root の持ち物として置く（署名専用の user は build しない・書けない）
  local asrc=$P/pkg/package/service/activation/release-activate.c nreal
  $S test -f $asrc || { echo 'tgz に起動元の source が無い'; return 1; }
  nreal=$($NODE -p 'fs.realpathSync(process.execPath)') && [ -f "$nreal" ] || { echo 'node の実体が分からない'; return 1; }
  rm -rf $STAGE/build && mkdir -p $STAGE/build && cc -O2 -Wall -Wextra -o $STAGE/build/release-activate $asrc || { echo '起動元を build できない'; return 1; }
  $S mkdir -p $P/libexec && $S chown root:wheel $P/libexec && $S chmod 755 $P/libexec || return 1
  $S install -o root -g wheel -m 755 $STAGE/build/release-activate $P/libexec/release-activate || return 1
  $S install -o root -g wheel -m 755 $nreal $P/libexec/node || return 1
  $P/libexec/node -v >/dev/null || { echo 'node の写しが動かない'; return 1; }
  echo "activate_src_sha256=$(shasum -a 256 $asrc | cut -d' ' -f1) activate_bin_sha256=$(shasum -a 256 $P/libexec/release-activate | cut -d' ' -f1)"
  echo "node_real=$nreal node_version=$($P/libexec/node -v) node_sha256=$(shasum -a 256 $P/libexec/node | cut -d' ' -f1)"
  $S chown -R $U:$U $P/data $P/etc $P/run $P/log $P/home || return 1
  $S chown ${EU}:staff $P/entry && $S chmod 700 $P/entry || return 1
  $S chown root:wheel $P && $S chmod 755 $P || return 1
  $S chmod 700 $P/data $P/etc $P/run $P/log $P/home || return 1
  $S chmod +a "user:$EU allow list,search" $P/run || return 1
  rm -rf $STAGE/render && render $CFGSRC $P/etc/config.json $STAGE/render || return 1
  $S chown $U:$U $P/etc/config.json && $S chmod 600 $P/etc/config.json || return 1
  if [ $LEDGER = 1 ]; then
    (cd / && $S -u $U sqlite3 -readonly $PROD/data/ledger.sqlite ".backup '$P/data/ledger.sqlite'") || { echo '台帳の写しが失敗'; return 1; }
    echo "ledger_copied bytes=$($S stat -f %z $P/data/ledger.sqlite)"
  fi
  $S install -o root -g wheel -m 644 $STAGE/render/$SVC.plist $P/$SVC.plist || return 1
  $S install -o root -g wheel -m 644 $STAGE/render/$ENT.plist $P/$ENT.plist || return 1
  $S launchctl bootstrap system $P/$SVC.plist || { echo 'worker の job の bootstrap が失敗'; return 1; }
  sleep 2
  echo "worker_pid_before_first_connect=$(jobpid $SVC)（空が正: 接続が来るまで起動しない）"
  $S launchctl bootstrap system $P/$ENT.plist || { echo '入口の bootstrap が失敗'; return 1; }
  ok=0; for i in $(seq 1 120); do sleep 2; [ "$(listening $EPORT)" != 0 ] && { ok=1; break; }; done
  [ $ok = 1 ] || { echo '入口が起動しない'; status; return 1; }
  echo "entry_ok worker_pid_after_entry_start=$(jobpid $SVC)"
  status
}

poke() { # 入口の user で socket へ接続だけして閉じる（要求は送らない）。launchd が worker を起動するかを見る
  local sock; sock=$(awk -v n=$EPRIN '$1==n{print $2}' $STAGE/render/sockets.txt 2>/dev/null)
  [ -n "$sock" ] || { echo 'render の sockets.txt が無い'; return 1; }
  echo "before_pid=$(jobpid $SVC) at=$(date '+%H:%M:%S')"
  (cd / && $S -u $EU $NODE -e 'const s=require("net").createConnection(process.argv[1]);const t=setTimeout(()=>{console.log("connect=timeout");process.exit(1)},5000);s.on("connect",()=>{clearTimeout(t);console.log("connect=ok");s.destroy()});s.on("error",e=>{clearTimeout(t);console.log("connect="+e.code);process.exit(1)})' $sock)
  sleep 2; echo "after_pid=$(jobpid $SVC) at=$(date '+%H:%M:%S')"
}

watch_idle() { # worker の pid の出現・消滅の時刻を記録する。kill はしない
  local t=0 prev='' cur
  while [ $t -le $MAXW ]; do
    cur=$(jobpid $SVC)
    [ "$cur" != "$prev" ] && echo "t=${t}s at=$(date '+%H:%M:%S') pid=${cur:-none}"
    prev=$cur; sleep 2; t=$((t + 2))
  done
  echo "watch_end pid=${prev:-none} last_exit=$($S launchctl print system/$SVC 2>/dev/null | awk -F'= ' '/last exit code/{print $2; exit}')"
}

down() {
  local l bad=0
  for l in $ENT $SVC; do if $S launchctl print system/$l >/dev/null 2>&1; then $S launchctl bootout system/$l || bad=1; fi; done
  sleep 3
  [ "$(listening $UPORT)" = 0 ] && [ "$(listening $EPORT)" = 0 ] || { echo 'まだ待ち受けが残っている。dir は消さない'; status; return 1; }
  if $S test -d $P/log; then mkdir -p $STAGE/logs && $S sh -c "cat $P/log/service.err.log" 2>/dev/null | sed -E 's#https?://[^ "]+#<url>#g' > $STAGE/logs/service.err.log; fi
  # 消すのは固定の名前の dir 1 つだけ（入口の npm cache もこの中）。利用者の npx cache には触れない
  [[ ${P:t} == superbash-release-sbdiso && $P != $PROD ]] && $S rm -rf $P || bad=1
  $S test -e $P && bad=1
  echo "down_bad=$bad"; status; return $bad
}

case $CMD in
  render) need_commit; [ -n "$OUT" ] || bad '--out が要る'; [ -e $OUT/config.json ] && bad '--out に config.json が既にある'; render $CFGSRC $OUT/config.json $OUT; rc=$?; echo "render_exit=$rc"; exit $rc ;;
  up) up; rc=$?; echo "up_exit=$rc"; exit $rc ;;
  status) status ;;
  poke) poke; rc=$?; echo "poke_exit=$rc"; exit $rc ;;
  watch-idle) watch_idle ;;
  down) down; rc=$?; echo "down_exit=$rc"; exit $rc ;;
  *) echo 'usage: isolate-worker.sh render | up | status | poke | watch-idle | down'; exit 2 ;;
esac
