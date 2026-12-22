export LC_ALL=C PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
mask() { sed -E 's/[0-9A-Fa-f]{40,}/<hex>/g; s#https?://[^ "]+#<url>#g' | cut -c1-400; }
lim() { perl -e 'alarm shift; exec @ARGV or exit 127' "$@"; }
P=/var/db/superbash-release-r10et
echo '##### 止まった session の残り'; ps -axo pid,user,etime,command | grep -E 'zsh -s|launchctl print|sudo -n' | grep -v grep | cut -c1-160 | head -10
echo '##### 本番（前）'
for l in io.agent-hand.release-service io.agent-hand.superbash-release; do echo "prod $l pid=$(lim 20 sudo -n launchctl print system/$l 2>/dev/null </dev/null | awk '$1=="pid"{print $3; exit}')"; done
echo "prod_config_sha=$(lim 20 sudo -n shasum -a 256 /var/db/superbash-release/etc/config.json </dev/null | cut -c1-16)"
cd ~/r10-etest-stage || { echo 'stage が無い'; echo SOCKSIGN_DONE; exit 0; }
[ -f in-hello-unsigned.zip ] && [ -f remote-sign.mjs ] || { echo '入力か remote-sign.mjs が無い'; ls; echo SOCKSIGN_DONE; exit 0; }
echo "entry_listen=$(lim 20 sudo -n lsof -nP -iTCP:17397 -sTCP:LISTEN 2>/dev/null </dev/null | grep -c LISTEN)"
echo '##### 署名（17397 経由、未登録製品、未署名の入力）'
rm -rf out-sock1; mkdir out-sock1
lim 240 node remote-sign.mjs --mcp http://127.0.0.1:17397/mcp --project r10-hello-sk --version 0.0.1 --kind cli-archive --file in-hello-unsigned.zip --out out-sock1 </dev/null 2>&1 | mask | tail -14; echo "sign_rc=${pipestatus[1]}"
echo '##### 成果物'; ls -la out-sock1 | cut -c1-140
for z in out-sock1/*.zip(N); do mkdir -p out-sock1/x && unzip -q -o $z -d out-sock1/x; done
for f in out-sock1/x/**/*(.N); do if file -b $f | grep -q Mach-O; then echo "--- $f"; codesign -dvv $f 2>&1 | grep -E 'Identifier|Authority|TeamIdentifier|flags' | mask; codesign --verify --strict $f; echo "verify_rc=$?"; fi; done
echo '##### 台帳（写し）'; (cd / && lim 20 sudo -n -u _sbrelease /usr/bin/sqlite3 -readonly $P/data/ledger.sqlite 'select principal, project, version, state, error_code from jobs order by rowid desc limit 5' </dev/null 2>&1 | mask)
echo '##### remote.sock 側の拒否（未登録製品）'
echo '--- 入口の plist の起動引数'; /usr/libexec/PlistBuddy -c 'Print :ProgramArguments' $P/io.agent-hand.superbash-release-r10et.plist 2>&1 | cut -c1-200
echo '--- CLI の候補'; lim 40 sudo -n find $P -maxdepth 8 -name '*.mjs' -not -path '*/node_modules/*/node_modules/*' </dev/null 2>/dev/null | grep -i -E 'cli|release' | head -10
CLI=$(lim 40 sudo -n find $P -maxdepth 8 -name 'cli.mjs' -not -path '*/node_modules/*/node_modules/*' </dev/null 2>/dev/null | head -1)
echo "cli=$CLI"
if [ -n "$CLI" ]; then
  rm -rf /tmp/r10sk; mkdir -m 755 /tmp/r10sk && cp remote-sign.mjs in-hello-unsigned.zip /tmp/r10sk/ && chmod 644 /tmp/r10sk/* && mkdir /tmp/r10sk/out && chmod 777 /tmp/r10sk/out
  echo "cli_readable_as_test=$(lim 20 sudo -n -u test test -r $CLI </dev/null && echo yes || echo no)"
  (cd /tmp/r10sk && lim 120 sudo -n -u test env PATH=$PATH HOME=/tmp/r10sk node remote-sign.mjs --cli $CLI --socket $P/run/remote.sock --project r10-hello-sk --version 0.0.2 --kind cli-archive --file in-hello-unsigned.zip --out out </dev/null 2>&1 | mask | tail -8; echo "deny_rc=${pipestatus[1]}")
  echo "deny_outputs=$(ls /tmp/r10sk/out | wc -l | tr -d ' ')"
else
  echo 'CLI が見つからない。拒否の試験は未実施'
fi
echo '##### 本番（後）'
for l in io.agent-hand.release-service io.agent-hand.superbash-release; do echo "prod $l pid=$(lim 20 sudo -n launchctl print system/$l 2>/dev/null </dev/null | awk '$1=="pid"{print $3; exit}')"; done
echo "prod_config_sha=$(lim 20 sudo -n shasum -a 256 /var/db/superbash-release/etc/config.json </dev/null | cut -c1-16)"
echo SOCKSIGN_DONE
