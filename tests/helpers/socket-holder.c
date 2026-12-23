/*
 * socket-holder: launchd の代役（test 用）。
 *
 * 使い方: socket-holder <mode の 8 進> <socket の絶対 path>... -- <program の絶対 path> [引数...]
 *
 * - 各 path に AF_UNIX/SOCK_STREAM を bind（既に物があれば失敗で終了 1）、chmod、listen(64)。自分では accept しない。
 * - 準備できたら stdout に "ready" を 1 行出す。以後の行（spawn / exit）も行ごとに flush する。
 * - どれかの socket が読める状態で子が居なければ fork し、子で fd の FD_CLOEXEC を外し、
 *   RELEASE_SERVICE_LISTEN_FDS に "fd:path" を改行区切りで置いて execv する。"spawn <通し番号> <pid>" を出す。
 * - 子が動いている間は socket を poll しない（子の終了と stdin だけを待つ）。
 *   子が終わったら "exit <通し番号> <終了 code | sig<番号>>" を出し、poll に戻る。連続起動は前回の spawn から 200ms 以上空ける。
 * - stdin が EOF になるか SIGTERM・SIGINT を受けたら、子へ SIGTERM、最長 10 秒待って SIGKILL、socket file を消して終了 0。
 */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define MIN_SPAWN_GAP_MS 200
#define KILL_WAIT_MS 10000

static int g_pipe[2] = {-1, -1};
static volatile sig_atomic_t g_term = 0;

static int g_nsock = 0;
static char **g_paths = NULL;
static int *g_fds = NULL;
static int *g_created = NULL;

static pid_t g_child = 0;
static long g_serial = 0;

static void on_signal(int sig) {
  int saved = errno;
  char c = 1;
  ssize_t r;
  if (sig == SIGTERM || sig == SIGINT) g_term = 1;
  r = write(g_pipe[1], &c, 1);
  (void)r;
  errno = saved;
}

static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void sleep_ms(long ms) {
  struct timespec ts;
  ts.tv_sec = ms / 1000;
  ts.tv_nsec = (ms % 1000) * 1000000L;
  nanosleep(&ts, NULL);
}

static void usage(void) {
  fputs("usage: socket-holder <mode(octal)> <socket path>... -- <program> [args...]\n", stderr);
  exit(2);
}

static void unlink_created(void) {
  int i;
  for (i = 0; i < g_nsock; i++) {
    if (g_created[i]) unlink(g_paths[i]);
  }
}

static void print_exit(int status) {
  if (WIFEXITED(status)) {
    printf("exit %ld %d\n", g_serial, WEXITSTATUS(status));
  } else if (WIFSIGNALED(status)) {
    printf("exit %ld sig%d\n", g_serial, WTERMSIG(status));
  } else {
    printf("exit %ld %d\n", g_serial, status);
  }
  fflush(stdout);
}

/* 子が終わっていれば回収して exit 行を出す。 */
static void reap(void) {
  int status;
  pid_t w;
  if (g_child <= 0) return;
  w = waitpid(g_child, &status, WNOHANG);
  if (w == g_child) {
    print_exit(status);
    g_child = 0;
  } else if (w < 0 && errno == ECHILD) {
    g_child = 0;
  }
}

static void spawn_child(const char *prog, char **prog_argv) {
  size_t cap = 1;
  char *envval;
  size_t off = 0;
  int i;
  pid_t pid;

  for (i = 0; i < g_nsock; i++) cap += strlen(g_paths[i]) + 16;
  envval = malloc(cap);
  if (!envval) {
    fputs("socket-holder: メモリ不足\n", stderr);
    return;
  }
  envval[0] = '\0';
  for (i = 0; i < g_nsock; i++) {
    int n = snprintf(envval + off, cap - off, "%s%d:%s", i ? "\n" : "", g_fds[i], g_paths[i]);
    if (n < 0 || (size_t)n >= cap - off) break;
    off += (size_t)n;
  }

  g_serial++;
  pid = fork();
  if (pid < 0) {
    fprintf(stderr, "socket-holder: fork に失敗: %s\n", strerror(errno));
    g_serial--;
    free(envval);
    return;
  }
  if (pid == 0) {
    int dn;
    for (i = 0; i < g_nsock; i++) fcntl(g_fds[i], F_SETFD, 0);
    setenv("RELEASE_SERVICE_LISTEN_FDS", envval, 1);
    dn = open("/dev/null", O_RDONLY);
    if (dn >= 0) {
      dup2(dn, 0);
      if (dn > 2) close(dn);
    }
    execv(prog, prog_argv);
    fprintf(stderr, "socket-holder: execv に失敗: %s: %s\n", prog, strerror(errno));
    _exit(127);
  }
  free(envval);
  g_child = pid;
  printf("spawn %ld %ld\n", g_serial, (long)pid);
  fflush(stdout);
}

static void shutdown_child(void) {
  int status;
  long long deadline;
  if (g_child <= 0) return;
  kill(g_child, SIGTERM);
  deadline = now_ms() + KILL_WAIT_MS;
  for (;;) {
    pid_t w = waitpid(g_child, &status, WNOHANG);
    if (w == g_child) break;
    if (w < 0 && errno != EINTR) {
      g_child = 0;
      return;
    }
    if (now_ms() >= deadline) {
      kill(g_child, SIGKILL);
      if (waitpid(g_child, &status, 0) != g_child) {
        g_child = 0;
        return;
      }
      break;
    }
    sleep_ms(10);
  }
  print_exit(status);
  g_child = 0;
}

int main(int argc, char **argv) {
  char *end = NULL;
  long mode;
  int sep = -1;
  int i;
  const char *prog;
  char **prog_argv;
  struct sigaction sa;
  struct pollfd *pfds;
  long long last_spawn = 0;
  int eof = 0;

  if (argc < 5) usage();
  mode = strtol(argv[1], &end, 8);
  if (end == argv[1] || *end != '\0' || mode < 0 || mode > 0777) usage();
  for (i = 2; i < argc; i++) {
    if (strcmp(argv[i], "--") == 0) {
      sep = i;
      break;
    }
  }
  if (sep < 3 || sep + 1 >= argc) usage();

  g_nsock = sep - 2;
  g_paths = &argv[2];
  prog = argv[sep + 1];
  prog_argv = &argv[sep + 1];
  g_fds = calloc((size_t)g_nsock, sizeof(int));
  g_created = calloc((size_t)g_nsock, sizeof(int));
  pfds = calloc((size_t)g_nsock + 2, sizeof(struct pollfd));
  if (!g_fds || !g_created || !pfds) {
    fputs("socket-holder: メモリ不足\n", stderr);
    return 1;
  }
  for (i = 0; i < g_nsock; i++) g_fds[i] = -1;

  if (pipe(g_pipe) != 0) {
    perror("socket-holder: pipe");
    return 1;
  }
  for (i = 0; i < 2; i++) {
    fcntl(g_pipe[i], F_SETFD, FD_CLOEXEC);
    fcntl(g_pipe[i], F_SETFL, fcntl(g_pipe[i], F_GETFL) | O_NONBLOCK);
  }

  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_signal;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGCHLD, &sa, NULL);

  umask(0177);
  for (i = 0; i < g_nsock; i++) {
    struct sockaddr_un addr;
    int fd;
    if (strlen(g_paths[i]) >= sizeof(addr.sun_path)) {
      fprintf(stderr, "socket-holder: path が長すぎる: %s\n", g_paths[i]);
      unlink_created();
      return 1;
    }
    fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
      perror("socket-holder: socket");
      unlink_created();
      return 1;
    }
    fcntl(fd, F_SETFD, FD_CLOEXEC);
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    strcpy(addr.sun_path, g_paths[i]);
    if (bind(fd, (struct sockaddr *)&addr, sizeof addr) != 0) {
      fprintf(stderr, "socket-holder: bind に失敗: %s: %s\n", g_paths[i], strerror(errno));
      close(fd);
      unlink_created();
      return 1;
    }
    g_created[i] = 1;
    if (chmod(g_paths[i], (mode_t)mode) != 0 || listen(fd, 64) != 0) {
      fprintf(stderr, "socket-holder: chmod/listen に失敗: %s: %s\n", g_paths[i], strerror(errno));
      close(fd);
      unlink_created();
      return 1;
    }
    g_fds[i] = fd;
  }

  puts("ready");
  fflush(stdout);

  for (;;) {
    int n = 0;
    int timeout = -1;
    int watch = 0;
    int r;

    if (g_term || eof) break;
    reap();

    pfds[n].fd = 0;
    pfds[n].events = POLLIN;
    pfds[n].revents = 0;
    n++;
    pfds[n].fd = g_pipe[0];
    pfds[n].events = POLLIN;
    pfds[n].revents = 0;
    n++;
    if (g_child == 0) {
      long long wait = last_spawn ? last_spawn + MIN_SPAWN_GAP_MS - now_ms() : 0;
      if (wait > 0) {
        timeout = (int)wait; /* 間隔を空ける間は socket を見ない */
      } else {
        watch = 1;
        for (i = 0; i < g_nsock; i++) {
          pfds[n].fd = g_fds[i];
          pfds[n].events = POLLIN;
          pfds[n].revents = 0;
          n++;
        }
      }
    }

    r = poll(pfds, (nfds_t)n, timeout);
    if (r < 0) {
      if (errno == EINTR) continue;
      perror("socket-holder: poll");
      break;
    }
    if (pfds[1].revents & POLLIN) {
      char buf[64];
      while (read(g_pipe[0], buf, sizeof buf) > 0) {
      }
    }
    if (pfds[0].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) {
      char buf[256];
      ssize_t k = read(0, buf, sizeof buf);
      if (k == 0 || (k < 0 && errno != EINTR && errno != EAGAIN)) eof = 1;
    }
    if (g_term || eof) break;
    reap();
    if (watch && g_child == 0) {
      int any = 0;
      for (i = 2; i < n; i++) {
        if (pfds[i].revents & (POLLIN | POLLHUP)) any = 1;
      }
      if (any) {
        last_spawn = now_ms();
        spawn_child(prog, prog_argv);
      }
    }
  }

  shutdown_child();
  unlink_created();
  return 0;
}
