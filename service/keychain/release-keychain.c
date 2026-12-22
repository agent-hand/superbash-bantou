// 署名専用の file 型 keychain の解錠・施錠・状態の読み取りだけをする小さな helper。
// 使い方: release-keychain unlock <keychain> <secret-file> | lock <keychain> | status <keychain>
// secret は file から直接読み、引数・環境変数・出力には載せない。対話（GUI の問い合わせ）は禁じる。
// file 型 keychain 用の SecKeychain の API は非推奨だが、LaunchDaemon から使える keychain はこの型だけ（Apple TN3137）。

#include <Security/Security.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#pragma clang diagnostic ignored "-Wdeprecated-declarations"

#define SECRET_MAX 255

static int usage(void) {
  fputs("usage: release-keychain unlock <keychain> <secret-file> | lock <keychain> | status <keychain>\n", stderr);
  return 64;
}

// secret の file: 普通の file・持ち主が自分・ほかの user に権限が無い・1〜255 byte。末尾の改行は除く。
static ssize_t read_secret(const char *file, char *buf) {
  int fd = open(file, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return -1;
  struct stat st;
  ssize_t n = -1;
  if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_uid == geteuid() && (st.st_mode & 077) == 0 && st.st_size > 0 && st.st_size <= SECRET_MAX + 1) {
    n = read(fd, buf, SECRET_MAX + 1);
    while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == '\r')) n--;
    if (n > SECRET_MAX) n = -1;
  }
  close(fd);
  return n > 0 ? n : -1;
}

int main(int argc, char **argv) {
  if (argc < 3 || argv[2][0] != '/') return usage();
  // root では動かさない（サービス用の user の keychain だけを扱う）。
  if (geteuid() == 0) {
    fputs("release-keychain: root では実行しない\n", stderr);
    return 77;
  }
  const char *op = argv[1];
  SecKeychainSetUserInteractionAllowed(false);
  SecKeychainRef kc = NULL;
  OSStatus s = SecKeychainOpen(argv[2], &kc);
  if (s != errSecSuccess || kc == NULL) {
    fprintf(stderr, "release-keychain: open が失敗 (%d)\n", (int)s);
    return 1;
  }
  if (strcmp(op, "lock") == 0 && argc == 3) {
    s = SecKeychainLock(kc);
    if (s != errSecSuccess) fprintf(stderr, "release-keychain: lock が失敗 (%d)\n", (int)s);
    CFRelease(kc);
    return s == errSecSuccess ? 0 : 1;
  }
  if (strcmp(op, "status") == 0 && argc == 3) {
    SecKeychainStatus st = 0;
    s = SecKeychainGetStatus(kc, &st);
    if (s != errSecSuccess) {
      fprintf(stderr, "release-keychain: status が失敗 (%d)\n", (int)s);
      CFRelease(kc);
      return 1;
    }
    puts((st & kSecUnlockStateStatus) ? "unlocked" : "locked");
    CFRelease(kc);
    return 0;
  }
  if (strcmp(op, "unlock") == 0 && argc == 4 && argv[3][0] == '/') {
    char buf[SECRET_MAX + 2];
    ssize_t n = read_secret(argv[3], buf);
    if (n < 0) {
      memset_s(buf, sizeof buf, 0, sizeof buf);
      fputs("release-keychain: secret の file が読めないか、形・権限が不正\n", stderr);
      CFRelease(kc);
      return 1;
    }
    s = SecKeychainUnlock(kc, (UInt32)n, buf, true);
    memset_s(buf, sizeof buf, 0, sizeof buf);
    if (s != errSecSuccess) fprintf(stderr, "release-keychain: unlock が失敗 (%d)\n", (int)s);
    CFRelease(kc);
    return s == errSecSuccess ? 0 : 1;
  }
  CFRelease(kc);
  return usage();
}
