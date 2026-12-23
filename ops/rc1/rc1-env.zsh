# rc1-switch.sh と iso-old.sh が読む共通の設定読み込み（単体では実行しない）。
# 実環境の値（path・label・port・user・repo の URL）は rc1.env に書き、repo には入れない。雛形は rc1.env.example。
# 読む file: 環境変数 RC1_ENV、無ければ script と同じ dir の rc1.env。
RC1_ENVF=${RC1_ENV:-$RC1_DIR/rc1.env}
rc1_envbad() { echo "usage error: 設定 file（$RC1_ENVF）: $1" >&2; exit 2; }
[ -f "$RC1_ENVF" ] || rc1_envbad '無い。rc1.env.example を写して値を入れる'
# sudo を使う script が読むので、持ち主が自分か root で、他人が書けない file だけ読む
rc1_o=$(stat -f %u "$RC1_ENVF")
{ [ "$rc1_o" = 0 ] || [ "$rc1_o" = "$(id -u)" ]; } || rc1_envbad '持ち主が自分でも root でもない'
[ -z "$(find "$RC1_ENVF" -maxdepth 0 \( -perm -020 -o -perm -002 \) 2>/dev/null)" ] || rc1_envbad '他人が書ける mode になっている'
RC1_ROOT=''; RC1_PLIST_DIR=''; RC1_LABEL_SVC=''; RC1_LABEL_ENT=''; RC1_SVC_USER=''; RC1_ENTRY_USER=''; RC1_ENTRY_PRINCIPAL=''
RC1_ENTRY_PORT=''; RC1_UPLOAD_PORT=''; RC1_NODE=''; RC1_REPO=''; RC1_OLD_TGZ=''; RC1_VERSION=''; RC1_STAGE=''
RC1_ISO_SUFFIX=''; RC1_ISO_ENTRY_PORT=''; RC1_ISO_UPLOAD_PORT=''
. "$RC1_ENVF" || rc1_envbad '読めない'
rc1_chk() { # <変数の名前> <正規表現> <説明>
  [[ ${(P)1} =~ $2 ]] || rc1_envbad "$1 は $3"
}
for rc1_v in RC1_ROOT RC1_PLIST_DIR RC1_NODE RC1_STAGE; do rc1_chk $rc1_v '^/[A-Za-z0-9._/-]+$' '絶対 path（英数字と . _ / - だけ）'; done
for rc1_v in RC1_LABEL_SVC RC1_LABEL_ENT RC1_SVC_USER RC1_ENTRY_USER RC1_ENTRY_PRINCIPAL; do rc1_chk $rc1_v '^[A-Za-z0-9._-]+$' '英数字と . _ - だけ'; done
for rc1_v in RC1_ENTRY_PORT RC1_UPLOAD_PORT; do rc1_chk $rc1_v '^[1-9][0-9]{1,4}$' 'port 番号'; done
rc1_chk RC1_REPO '^git\+https://[A-Za-z0-9._/-]+$' 'git+https:// で始まる URL'
rc1_chk RC1_OLD_TGZ '^[A-Za-z0-9._-]+\.tgz$' '旧 toolset の tgz の file 名（pkg/ の下）'
rc1_chk RC1_VERSION '^[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*$' '入れる package の版'
[ "$RC1_LABEL_SVC" != "$RC1_LABEL_ENT" ] || rc1_envbad 'label が重なっている'
[ "$RC1_ENTRY_PORT" != "$RC1_UPLOAD_PORT" ] || rc1_envbad 'port が重なっている'
[ -x "$RC1_NODE" ] || rc1_envbad 'RC1_NODE が実行できない'
rc1_env_iso() { # 隔離の値。隔離の root は RC1_ROOT に RC1_ISO_SUFFIX を付けた物で、本番の root と同じにはならない
  local v
  rc1_chk RC1_ISO_SUFFIX '^-[a-z0-9]+$' '- で始まる英小文字と数字'
  for v in RC1_ISO_ENTRY_PORT RC1_ISO_UPLOAD_PORT; do rc1_chk $v '^[1-9][0-9]{1,4}$' 'port 番号'; done
  [ "$(print -l $RC1_ENTRY_PORT $RC1_UPLOAD_PORT $RC1_ISO_ENTRY_PORT $RC1_ISO_UPLOAD_PORT | sort -u | wc -l | tr -d ' ')" = 4 ] || rc1_envbad '隔離の port が本番の port と重なっている'
}
export PATH=${RC1_NODE:h}:/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
