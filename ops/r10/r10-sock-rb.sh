export LC_ALL=C PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
mask() { sed -E 's/[0-9A-Fa-f]{40,}/<hex>/g; s#https?://[^ "]+#<url>#g' | cut -c1-400; }
lim() { perl -e 'alarm shift; exec @ARGV or exit 127' "$@"; }
P=/var/db/superbash-release-r10et
prod() { for l in io.agent-hand.release-service io.agent-hand.superbash-release; do echo "prod $l pid=$(lim 20 sudo -n launchctl print system/$l 2>/dev/null </dev/null | awk '$1=="pid"{print $3; exit}')"; done; echo "prod_config_sha=$(lim 20 sudo -n shasum -a 256 /var/db/superbash-release/etc/config.json </dev/null | cut -c1-16) prod_plist_sha=$(shasum -a 256 /Library/LaunchDaemons/io.agent-hand.superbash-release.plist | cut -c1-16)"; lim 20 sudo -n ls -led /var/db/superbash-release/run </dev/null; }
echo '##### 残り process の終了'
c=$(ps -o command= -p 75514 2>/dev/null); case "$c" in 'sudo -n launchctl print system/io.agent-hand.release-service'*) lim 20 sudo -n kill 75514 </dev/null; echo "kill_75514_rc=$?";; *) echo "75514 は対象外か既に無い: ${c:0:80}";; esac
for p in 75513 75494; do c=$(ps -o command= -p $p 2>/dev/null); if [ "$c" = 'zsh -s' ]; then kill $p; echo "kill_${p}_rc=$?"; else echo "$p は対象外か既に無い: ${c:0:80}"; fi; done
sleep 2; echo "left=$(ps -axo pid,command | grep -E '^ *(75494|75513|75514) ' | wc -l | tr -d ' ')"
echo '##### 本番（前）'; prod
export R10S_ROOT=$P R10S_SVC=io.agent-hand.release-service-r10et R10S_ENT=io.agent-hand.superbash-release-r10et R10S_ENTPLIST=$P/io.agent-hand.superbash-release-r10et.plist R10S_EPORT=17397 R10S_UPORT=8445
echo '##### 写し rollback'; lim 300 zsh ~/r10-sock-stage/r10-sock.sh rollback </dev/null 2>&1 | mask
echo '##### 写し status（後）'; lim 120 zsh ~/r10-sock-stage/r10-sock.sh status </dev/null 2>&1 | mask
unset R10S_ROOT R10S_SVC R10S_ENT R10S_ENTPLIST R10S_EPORT R10S_UPORT
echo '##### 写しの run/ と plist の socket'; lim 20 sudo -n ls -lea $P/run </dev/null | cut -c1-140; /usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:RELEASE_SERVICE_SOCKET' $P/io.agent-hand.superbash-release-r10et.plist 2>&1
echo '##### 写しの config の形'; lim 20 sudo -n node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const g=Object.values(c.projects).filter(p=>p.grants&&p.grants["r10-sign"]).length;console.log("sockets="+JSON.stringify(c.sockets.map(s=>[s.principal,s.mode]))+" policies="+JSON.stringify(Object.keys(c.policies||{}))+" grants_r10sign="+g+"/"+Object.keys(c.projects).length)' $P/etc/config.json </dev/null
echo '##### rollback 後の呼出し（17397 経由、未登録製品）'
cd ~/r10-etest-stage && rm -rf out-sock2 && mkdir out-sock2 && { lim 120 node remote-sign.mjs --mcp http://127.0.0.1:17397/mcp --project r10-hello-sk --version 0.0.3 --kind cli-archive --file in-hello-unsigned.zip --out out-sock2 </dev/null 2>&1 | mask | tail -6; echo "after_rc=${pipestatus[1]}"; echo "after_outputs=$(ls out-sock2 | wc -l | tr -d ' ')"; }
echo '##### 本番（後）'; prod
echo SOCKRB_DONE
