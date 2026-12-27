/*
 * macOS 的 OpenChatCut 作品锁。只实现 occ-engine.ts 使用的 flock 调用形式。
 * 锁由内核随进程退出释放，超时沿用 Linux 服务的冲突退出码。
 */
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/file.h>
#include <time.h>
#include <unistd.h>

/** 验证固定协议并持有作品锁进入 Node。参数和标准输入原样传给剪辑引擎。 */
int main(int argc, char *argv[]) {
    if (argc < 8 || strcmp(argv[1], "--no-fork") ||
        strcmp(argv[2], "--timeout") || strcmp(argv[3], "12") ||
        strcmp(argv[4], "--conflict-exit-code") || strcmp(argv[5], "75") ||
        argv[6][0] != '/' || argv[7][0] != '/') return 64;
    int fd = open(argv[6], O_CREAT | O_RDWR | O_NOFOLLOW, 0600);
    if (fd == -1) return 73;
    struct timespec start, now;
    if (clock_gettime(CLOCK_MONOTONIC, &start)) return 74;
    while (flock(fd, LOCK_EX | LOCK_NB) == -1) {
        if (errno != EWOULDBLOCK && errno != EINTR) return 74;
        if (clock_gettime(CLOCK_MONOTONIC, &now)) return 74;
        if ((now.tv_sec - start.tv_sec) * 1000000000LL + now.tv_nsec - start.tv_nsec >= 12000000000LL) return 75;
        nanosleep(&(struct timespec){.tv_nsec = 50000000L}, NULL);
    }
    execv(argv[7], &argv[7]);
    return 126;
}
