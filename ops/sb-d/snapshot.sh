#!/bin/zsh
# SB-D 3 の復旧準備: 切替の直前の現行状態（入口と service の plist・管理設定・現行 toolset tgz・台帳の dump・run の ACL）を
# root だけが読める別 dir へ写す。本番の file は読むだけで、変えない・消さない。launchd・process・鍵・keychain には触れない。
# 使い方（mac200 の上で）:
#   snapshot.sh plan                                   読み取りだけ。写す物・大きさ・sha256 先頭・台帳の件数を出す
#   snapshot.sh take --approved-by <#22 の承認コメント>   $DEST/<時刻>/ を作って写し、MANIFEST と照合する
#   snapshot.sh verify <dir>                           控えを MANIFEST と照合し、今の本番と同じか違うかを出す
# 戻す操作はここに入れない（切替 script の rollback が、verify に通った控えから行う）。
# 試験用: SBD_ROOT・SBD_DEST・SBD_LD・SBD_NOSUDO=1（手元の偽 root でだけ使う）。
set -u
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
ROOT=${SBD_ROOT:-/var/db/superbash-release}
DEST=${SBD_DEST:-/var/db/superbash-release.sbd-backup}
LD=${SBD_LD:-/Library/LaunchDaemons}
U=_sbrelease
if [ -n "${SBD_NOSUDO:-}" ]; then S=(); asu() { "$@"; }; else S=(sudo -n); asu() { (cd / && sudo -n -u $U "$@"); }; fi
ENTPL=$LD/io.agent-hand.superbash-release.plist
SVCPL=$LD/io.agent-hand.release-service.plist
L=$ROOT/data/ledger.sqlite
sha() { $S shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1; }
write_root() { $S sh -c 'umask 077; cat > "$1"' sh "$1"; }
tgz_path() { $S plutil -extract ProgramArguments json -o - $ENTPL 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const a=JSON.parse(s).find(x=>x.startsWith("file:"));console.log(a?a.slice(5):"")}catch{console.log("")}})'; }
items() { # 「控えの名前<TAB>本番の path」
  print -r -- "entry.plist	$ENTPL"
  print -r -- "service.plist	$SVCPL"
  print -r -- "config.json	$ROOT/etc/config.json"
  local t=$(tgz_path); [ -n "$t" ] && print -r -- "toolset.tgz	$t"
}
q() { asu /usr/bin/sqlite3 -readonly $L "$1" 2>&1; }
ledger_line() { echo "ledger: jobs=$(q 'select count(*) from jobs') unfinished=$(q "select count(*) from jobs where state not in ('succeeded','failed')") by_state=$(q 'select principal,state,count(*) from jobs group by 1,2 order by 1,2' | tr '\n' ' ')"; }

plan() {
  echo "date=$(date '+%Y-%m-%d %H:%M:%S %Z') root=$ROOT dest=$DEST"
  local miss=0
  items | while IFS=$'\t' read n p; do
    if $S test -f "$p"; then echo "item $n path=$p bytes=$($S stat -f %z "$p") sha16=$(sha "$p" | cut -c1-16)"; else echo "item $n path=$p MISSING"; fi
  done
  items | while IFS=$'\t' read n p; do $S test -f "$p" || miss=1; done
  [ "$(items | wc -l | tr -d ' ')" = 4 ] || { echo '入口の plist から toolset の file: を読めない'; miss=1; }
  ledger_line
  echo "run_acl_lines=$($S ls -led $ROOT/run 2>/dev/null | wc -l | tr -d ' ')"
  echo "dest_exists=$($S test -d $DEST && echo yes || echo no) existing_snapshots=$($S find $DEST -maxdepth 1 -mindepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')"
  echo "free_kb=$(df -k ${DEST:h} | awk 'NR==2{print $4}')"
  [ $miss = 0 ] && echo 'plan=ok' || { echo 'plan=incomplete'; return 1; }
}

verify() { # <dir>
  local D=$1 bad=0 n want got
  $S test -f $D/MANIFEST.sha256 || { echo "MANIFEST が無い: $D"; return 1; }
  $S cat $D/MANIFEST.sha256 | while read want n; do
    got=$(sha $D/$n)
    if [ "$got" = "$want" ]; then echo "manifest $n=pass"; else echo "manifest $n=fail"; bad=1; fi
  done
  items | while IFS=$'\t' read n p; do
    [ "$(sha $D/$n)" = "$(sha "$p")" ] && echo "live $n=same" || echo "live $n=differs（本番が控えの後に変わった）"
  done
  echo "dump_jobs=$($S grep -c -E '^INSERT INTO "?jobs"? ' $D/ledger.dump.sql 2>/dev/null) live_jobs=$(q 'select count(*) from jobs')"
  [ $bad = 0 ] && echo 'verify=ok' || { echo 'verify=failed'; return 1; }
}

take() { # <承認>
  [ -n "$1" ] || { echo '--approved-by <#22 の承認コメント> が要る。何もしない'; return 2; }
  plan || { echo '写す物が揃っていない。何もしない'; return 1; }
  local D=$DEST/$(date +%Y%m%d-%H%M%S) n p
  $S mkdir -p -m 700 $DEST || return 1
  $S mkdir -m 700 $D || { echo "控えの dir を作れない（既に在る物は上書きしない）: $D"; return 1; }
  local cf=0
  items | while IFS=$'\t' read n p; do $S cp -p "$p" $D/$n || cf=1; done
  [ $cf = 0 ] || { echo 'copy が失敗'; return 1; }
  asu /usr/bin/sqlite3 -readonly $L .dump | write_root $D/ledger.dump.sql; [ ${pipestatus[1]} = 0 ] || { echo '台帳の dump が失敗'; return 1; }
  $S ls -led $ROOT/run | write_root $D/run-acl.txt
  { echo "taken_at=$(date '+%Y-%m-%d %H:%M:%S %Z')"; echo "approved_by=$1"; items | while IFS=$'\t' read n p; do echo "source $n=$p"; done; ledger_line; } | write_root $D/SOURCE.txt
  $S find $D -maxdepth 1 -type f ! -name MANIFEST.sha256 | sort | while read p; do echo "$(sha $p) ${p:t}"; done | write_root $D/MANIFEST.sha256
  echo "snapshot=$D"
  verify $D
}

case ${1:-} in
  plan) plan;;
  take) [ "${2:-}" = --approved-by ] || { echo '--approved-by <#22 の承認コメント> が要る。何もしない'; exit 2; }; take "${3:-}";;
  verify) [ -n "${2:-}" ] || { echo 'usage: snapshot.sh verify <dir>'; exit 2; }; verify $2;;
  *) echo 'usage: snapshot.sh plan | take --approved-by <text> | verify <dir>'; exit 2;;
esac
