# 本番 7391 の切替（mac200 で zsh で実行）。R10S_* は使わない。確認が 1 つでも失敗したら rollback する
export LC_ALL=C PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
mask() { sed -E 's/[0-9A-Fa-f]{40,}/<hex>/g; s#https?://[^ "]+#<url>#g' | cut -c1-300; }
lim() { perl -e 'alarm shift; exec @ARGV or exit 127' "$@"; }
GOOD=f1179777834a55abe5cb91e4aa7184853d3fe1d3230cbbf4a691afbac9f1464b
U=http://127.0.0.1:7391/mcp
S=$HOME/r10-sock-stage
P=/var/db/superbash-release
PL=/Library/LaunchDaemons/io.agent-hand.superbash-release.plist
jp() { lim 20 sudo -n launchctl print system/$1 2>/dev/null </dev/null | awk '$1=="pid"{print $3; exit}'; }
key() { echo "KEY svc_pid=$(jp io.agent-hand.release-service) ent_pid=$(jp io.agent-hand.superbash-release) cfg=$(sudo -n shasum -a 256 $P/etc/config.json | cut -c1-16) tgz=$(sudo -n shasum -a 256 $P/pkg/superbash-bantou-0.9.0.tgz | cut -c1-16) plist=$(shasum -a 256 $PL | cut -c1-16) plist_sock=$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:RELEASE_SERVICE_SOCKET' $PL 2>&1 | cut -c1-80)"; }
est() { local a b; a=$(sudo -n lsof -nP -iTCP:7391 -sTCP:ESTABLISHED 2>/dev/null </dev/null | grep -c ESTABLISHED); b=$(sudo -n lsof -nP -iTCP:8443 -sTCP:ESTABLISHED 2>/dev/null </dev/null | grep -c ESTABLISHED); echo $(( a + b )); }
ledger() { (cd / && lim 20 sudo -n -u _sbrelease /usr/bin/sqlite3 -readonly $P/data/ledger.sqlite "$1" </dev/null 2>&1); }
echo "start=$(date '+%H:%M:%S')"
if [ "$(env | grep -c '^R10S_')" != 0 ]; then echo 'R10S_* が設定されている。何もしない'; echo PROD_DONE; exit 0; fi
[ "$(shasum -a 256 $S/superbash-bantou-0.9.0.tgz.new | cut -d' ' -f1)" = $GOOD ] || { echo 'stage の tgz が候補と違う。何もしない'; echo PROD_DONE; exit 0; }
[ -f $HOME/r10-etest-stage/in-hello-unsigned.zip ] && [ -f $HOME/r10-etest-stage/remote-sign.mjs ] || { echo '署名の入力か remote-sign.mjs が無い。何もしない'; echo PROD_DONE; exit 0; }
echo '##### 前'; key
echo "ledger_before=$(ledger 'select principal, state, count(*) from jobs group by 1,2' | tr '\n' ' ')"
JOB=$(ledger "select * from jobs where state='succeeded' order by rowid desc limit 1" | grep -o -E 'job_[A-Z0-9]+' | head -1)
echo "old_job=$JOB"
[ -n "$JOB" ] || { echo '既存の job が読めない。何もしない'; echo PROD_DONE; exit 0; }
echo '##### 切替前の MCP session を作る（読み取りの呼び出し 1 回）'
lim 90 node $S/mcp-probe.mjs init $U $JOB $S/prod-sid.txt </dev/null 2>&1 | cut -c1-400; prc=${pipestatus[1]}; echo "probe_init_rc=$prc"
[ "$prc" = 0 ] || { echo '切替前の呼び出しが通らない。何もしない'; key; echo PROD_DONE; exit 0; }
e=1; for i in $(seq 1 20); do e=$(est); [ "$e" = 0 ] && break; sleep 3; done
echo "established_before_apply=$e"
[ "$e" = 0 ] || { echo '確立済みの接続が 0 にならない。何もしない'; sudo -n lsof -nP -iTCP:7391 -sTCP:ESTABLISHED 2>/dev/null </dev/null | cut -c1-160 | head -6; key; echo PROD_DONE; exit 0; }
echo '##### apply（R10S_* なし）'
t0=$(date +%s)
lim 200 zsh $S/r10-sock.sh apply $GOOD </dev/null 2>&1 | mask | tail -45; arc=${pipestatus[1]}
echo "apply_exit=$arc apply_seconds=$(( $(date +%s) - t0 ))"; key
if [ "$arc" != 0 ]; then echo 'apply が 0 以外で終わった（script の中で止まったか、自動で戻した）。確認はしない'; echo "listen: $(sudo -n lsof -nP -iTCP:7391 -sTCP:LISTEN 2>/dev/null </dev/null | awk 'NR>1{print $1,$2}' | sort -u | tr '\n' ' ') / $(sudo -n lsof -nP -iTCP:8443 -sTCP:LISTEN 2>/dev/null </dev/null | awk 'NR>1{print $1,$2}' | sort -u | tr '\n' ' ')"; echo RESULT=apply_failed; echo PROD_DONE; exit 0; fi
fail=0
echo '##### 再接続と既存 job の参照（同じ URL、切替前の session id を使い直す）'
lim 120 node $S/mcp-probe.mjs reuse $U $JOB $S/prod-sid.txt </dev/null 2>&1 | cut -c1-400; rrc=${pipestatus[1]}; echo "probe_reuse_rc=$rrc"
[ "$rrc" = 0 ] || fail=1
echo '##### 実署名と成果物取得（同じ URL、未登録製品、未署名の入力）'
cd $HOME/r10-etest-stage || fail=1
rm -rf out-prod1; mkdir out-prod1
lim 180 node remote-sign.mjs --mcp $U --project r10-hello-sk --version 0.1.0 --kind cli-archive --file in-hello-unsigned.zip --out out-prod1 </dev/null 2>&1 | mask | tail -14; src=${pipestatus[1]}; echo "sign_rc=$src"
[ "$src" = 0 ] || fail=1
ls -la out-prod1 | cut -c1-140
for z in out-prod1/*.zip(N); do mkdir -p out-prod1/x && unzip -q -o $z -d out-prod1/x; done
vok=0
for f in out-prod1/x/**/*(.N); do if file -b $f | grep -q Mach-O; then echo "--- $f"; codesign -dvv $f 2>&1 | grep -E 'Identifier|Authority|TeamIdentifier|flags' | mask; codesign --verify --strict $f; vr=$?; echo "verify_rc=$vr"; if [ $vr = 0 ] && codesign -dvv $f 2>&1 | grep -q 'Authority=bantou code signing'; then vok=1; else fail=1; fi; fi; done
echo "signed_macho_ok=$vok"; [ $vok = 1 ] || fail=1
echo '##### 台帳（本番）'
echo "ledger_after=$(ledger 'select principal, state, count(*) from jobs group by 1,2' | tr '\n' ' ')"
ledger 'select * from jobs order by rowid desc limit 1' | mask | cut -d'|' -f1-6
echo "fail=$fail"
if [ $fail != 0 ]; then
  echo '##### 確認が失敗したので rollback'
  t0=$(date +%s); lim 150 zsh $S/r10-sock.sh rollback </dev/null 2>&1 | mask | tail -25; echo "rollback_exit=${pipestatus[1]} rollback_seconds=$(( $(date +%s) - t0 ))"; key
  echo RESULT=rolled_back
else
  echo RESULT=switched
fi
echo "listen: $(sudo -n lsof -nP -iTCP:7391 -sTCP:LISTEN 2>/dev/null </dev/null | awk 'NR>1{print $1,$2}' | sort -u | tr '\n' ' ') / $(sudo -n lsof -nP -iTCP:8443 -sTCP:LISTEN 2>/dev/null </dev/null | awk 'NR>1{print $1,$2}' | sort -u | tr '\n' ' ')"
echo "established_after=$(est) end=$(date '+%H:%M:%S')"
echo PROD_DONE
