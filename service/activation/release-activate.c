// release-activate: launchd が待ち受けている socket を受け取り、plist で決めた program へ渡して入れ替わる（要求時起動の起動元）。
//
// - plist の Sockets の名前は "release" の 1 つ（中に socket を並べてよい）。
// - 受け取った socket は fd のまま引き継ぎ、環境変数 RELEASE_SERVICE_LISTEN_FDS に 1 行ずつ「fd:path」で渡す。path は getsockname で得た物（要求の側からは決められない）。
// - 実行する物と引数は、この program の引数（= root の持ち物の plist の ProgramArguments）だけで決まる。要求の側からは何も受け取らない。
// - 実行する物は、symlink でない通常の file で、持ち主が root か自分、group・other が書けない事。
// - 引き継ぐ fd は 0・1・2 と受け取った socket だけ。ほかは閉じる。
// - 環境変数は launchd と plist（root の持ち物）が決めた物をそのまま渡し、RELEASE_SERVICE_LISTEN_FDS だけを上書きする。
// - setuid しない。権限は launchd の UserName のまま。鍵・設定・台帳は読まない。
//
// build: cc -O2 -Wall -Wextra -o release-activate release-activate.c（macOS だけ）

#include <errno.h>
#include <fcntl.h>
#include <launch.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define SOCKETS_NAME "release"
#define FDS_ENV "RELEASE_SERVICE_LISTEN_FDS"
#define MAX_SOCKETS 16
#define MAX_FD_SCAN 65536

static int fail(const char *what, int code) {
  fprintf(stderr, "release-activate: %s\n", what);
  return code;
}

int main(int argc, char **argv) {
  if (argc < 2 || argv[1][0] != '/') return fail("実行する物を絶対 path で渡す", 64);

  struct stat st;
  if (lstat(argv[1], &st) != 0) return fail("実行する物が無い", 66);
  if (!S_ISREG(st.st_mode)) return fail("実行する物が通常の file でない（symlink は不可）", 66);
  if (st.st_uid != 0 && st.st_uid != geteuid()) return fail("実行する物の持ち主が root でも自分でもない", 66);
  if (st.st_mode & (S_IWGRP | S_IWOTH)) return fail("実行する物を、ほかの user が書ける", 66);

  int *fds = NULL;
  size_t count = 0;
  int rc = launch_activate_socket(SOCKETS_NAME, &fds, &count);
  if (rc != 0) {
    fprintf(stderr, "release-activate: launchd から socket を受け取れない（%s）\n", strerror(rc));
    return 69;
  }
  if (count == 0 || count > MAX_SOCKETS) return fail("socket の数が不正", 69);

  int kept[MAX_SOCKETS];
  char list[MAX_SOCKETS * (sizeof(((struct sockaddr_un *)0)->sun_path) + 16)];
  size_t off = 0;
  for (size_t i = 0; i < count; i++) {
    struct sockaddr_un addr;
    socklen_t len = sizeof(addr);
    int type = 0;
    socklen_t tlen = sizeof(type);
    memset(&addr, 0, sizeof(addr));
    if (fds[i] < 3) return fail("socket の fd が不正", 69);
    if (getsockname(fds[i], (struct sockaddr *)&addr, &len) != 0 || addr.sun_family != AF_UNIX) return fail("Unix socket でない物を受け取った", 69);
    if (getsockopt(fds[i], SOL_SOCKET, SO_TYPE, &type, &tlen) != 0 || type != SOCK_STREAM) return fail("stream でない socket を受け取った", 69);
    char p[sizeof(addr.sun_path) + 1];
    memcpy(p, addr.sun_path, sizeof(addr.sun_path));
    p[sizeof(addr.sun_path)] = '\0';
    if (p[0] != '/' || strchr(p, '\n') != NULL) return fail("socket の path が不正", 69);
    int flags = fcntl(fds[i], F_GETFD);
    if (flags < 0 || fcntl(fds[i], F_SETFD, flags & ~FD_CLOEXEC) != 0) return fail("socket を引き継げない", 69);
    int n = snprintf(list + off, sizeof(list) - off, "%s%d:%s", i ? "\n" : "", fds[i], p);
    if (n < 0 || (size_t)n >= sizeof(list) - off) return fail("socket の一覧が長すぎる", 69);
    off += (size_t)n;
    kept[i] = fds[i];
  }
  free(fds);

  // 受け取った socket のほかは引き継がない。
  long max = sysconf(_SC_OPEN_MAX);
  if (max < 0 || max > MAX_FD_SCAN) max = MAX_FD_SCAN;
  for (int fd = 3; fd < (int)max; fd++) {
    int keep = 0;
    for (size_t i = 0; i < count; i++) {
      if (kept[i] == fd) keep = 1;
    }
    if (!keep) close(fd);
  }

  if (setenv(FDS_ENV, list, 1) != 0) return fail("環境変数を置けない", 71);
  execv(argv[1], argv + 1);
  fprintf(stderr, "release-activate: 実行できない（%s）\n", strerror(errno));
  return 71;
}
