// 合成 CLI（#22 SB-D の別 Mac 実測用）。版と nonce は -D で埋め込む。
#include <stdio.h>

#ifndef SBD_VERSION
#define SBD_VERSION "0.0.0"
#endif
#ifndef SBD_NONCE
#define SBD_NONCE "none"
#endif

int main(void) {
  printf("sbd-hello %s %s\n", SBD_VERSION, SBD_NONCE);
  return 0;
}
