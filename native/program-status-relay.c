#define _DEFAULT_SOURCE
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <util.h>
#else
#include <pty.h>
#include <sys/prctl.h>
#endif

/* The Bun entry authenticates the plan, then passes it in a private socket. */
#define BUF_SIZE (64 * 1024)
#define READ_SIZE 16384
#define MAX_LAUNCH (256 * 1024)

static const unsigned char probe_bel[] = "\033]7501;?\007";
static const unsigned char probe_st[] = "\033]7501;?\033\\";
static const int watched[] = {SIGCHLD, SIGWINCH, SIGHUP, SIGTERM, SIGINT, SIGQUIT};
static int wake_fd = -1;
static volatile sig_atomic_t pending_signals;

typedef struct {
    unsigned char data[BUF_SIZE];
    size_t start, end;
} Queue;

static size_t available(const Queue *q) { return q->end - q->start; }

static size_t room(Queue *q) {
    if (q->start > 0) {
        memmove(q->data, q->data + q->start, available(q));
        q->end -= q->start;
        q->start = 0;
    }
    return sizeof q->data - q->end;
}

static void consume(Queue *q, size_t count) {
    q->start += count;
    if (q->start == q->end) q->start = q->end = 0;
}

static bool temporary_io_error(void) {
    return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR;
}

/* Positive progress, zero would block, negative permanent failure. */
static int write_queue(int fd, Queue *q) {
    if (!available(q)) return 0;
    ssize_t n = write(fd, q->data + q->start, available(q));
    if (n < 0) return temporary_io_error() ? 0 : -1;
    consume(q, (size_t)n);
    return (int)n;
}

static int read_queue(int fd, Queue *q) {
    size_t capacity = room(q);
    if (!capacity) return 0;
    ssize_t n = read(fd, q->data + q->end, capacity < READ_SIZE ? capacity : READ_SIZE);
    if (n <= 0) return n < 0 && temporary_io_error() ? 0 : -1;
    q->end += (size_t)n;
    return (int)n;
}

static int64_t now_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return now.tv_sec * 1000LL + now.tv_nsec / 1000000;
}

static void signal_handler(int sig) {
    int saved_errno = errno;
    for (size_t i = 0; i < sizeof watched / sizeof watched[0]; ++i) {
        if (watched[i] == sig) pending_signals |= 1 << i;
    }
    const unsigned char byte = 0;
    if (wake_fd >= 0) {
        ssize_t wake = write(wake_fd, &byte, 1);
        (void)wake; /* Full pipe already wakes the main loop. */
    }
    errno = saved_errno;
}

static int install_signals(sigset_t *mask, sigset_t *previous, int pipes[2]) {
    if (pipe(pipes) != 0) return -1;
    for (size_t i = 0; i < 2; ++i) {
        if (fcntl(pipes[i], F_SETFL, O_NONBLOCK) < 0 || fcntl(pipes[i], F_SETFD, FD_CLOEXEC) < 0) return -1;
    }
    wake_fd = pipes[1];
    sigemptyset(mask);
    for (size_t i = 0; i < sizeof watched / sizeof watched[0]; ++i) sigaddset(mask, watched[i]);
    if (sigprocmask(SIG_BLOCK, mask, previous) < 0) return -1;
    struct sigaction handler = { .sa_handler = signal_handler, .sa_mask = *mask };
    for (size_t i = 0; i < sizeof watched / sizeof watched[0]; ++i) {
        if (sigaction(watched[i], &handler, NULL) < 0) return -1;
    }
    if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) return -1;
    return 0;
}

static int collect_signals(const sigset_t *mask, int read_fd) {
    sigset_t previous;
    sigprocmask(SIG_BLOCK, mask, &previous);
    unsigned char bytes[64];
    while (read(read_fd, bytes, sizeof bytes) > 0) {}
    int signals = pending_signals;
    pending_signals = 0;
    sigprocmask(SIG_SETMASK, &previous, NULL);
    return signals;
}

static struct termios inner_termios(void) {
    struct termios t = {0};
    t.c_iflag = ICRNL | IXON | IXANY | IMAXBEL | BRKINT;
#ifdef IUTF8
    t.c_iflag |= IUTF8;
#endif
    t.c_oflag = OPOST | ONLCR;
    t.c_cflag = CREAD | CS8 | HUPCL;
    t.c_lflag = ICANON | ISIG | IEXTEN | ECHO | ECHOE | ECHOK | ECHOKE | ECHOCTL;
    t.c_cc[VEOF] = 4;
    t.c_cc[VEOL] = t.c_cc[VEOL2] = (cc_t)-1;
    t.c_cc[VERASE] = 0x7f;
    t.c_cc[VWERASE] = 23;
    t.c_cc[VKILL] = 21;
    t.c_cc[VREPRINT] = 18;
    t.c_cc[VINTR] = 3;
    t.c_cc[VQUIT] = 28;
    t.c_cc[VSUSP] = 26;
    t.c_cc[VSTART] = 17;
    t.c_cc[VSTOP] = 19;
    t.c_cc[VLNEXT] = 22;
    t.c_cc[VDISCARD] = 15;
    t.c_cc[VMIN] = 1;
#ifdef __APPLE__
    t.c_cc[VDSUSP] = 25;
    t.c_cc[VSTATUS] = 20;
#endif
    cfsetispeed(&t, B38400);
    cfsetospeed(&t, B38400);
    return t;
}

static struct winsize pane_size(void) {
    struct winsize size = {0};
    ioctl(STDOUT_FILENO, TIOCGWINSZ, &size);
    if (!size.ws_col) size.ws_col = 80;
    if (!size.ws_row) size.ws_row = 24;
    return size;
}

/* Stop processing the output after a probe until its reply is written to the
 * master. A writable master can accept the reply in several short writes. */
static bool scan(Queue *frames, Queue *to_pane, Queue *to_cli, bool force, bool reply, int64_t *held_until) {
    size_t pane_room = room(to_pane);
    while (available(frames)) {
        const unsigned char *p = frames->data + frames->start;
        size_t n = available(frames);
        size_t bel_len = sizeof probe_bel - 1, st_len = sizeof probe_st - 1;
        bool bel = *p == 27 && memcmp(p, probe_bel, n < bel_len ? n : bel_len) == 0;
        bool st = *p == 27 && memcmp(p, probe_st, n < st_len ? n : st_len) == 0;
        if ((bel && n >= bel_len) || (st && n >= st_len)) {
            if (reply) {
                if (room(to_cli) < st_len) return false;
                memcpy(to_cli->data + to_cli->end, probe_st, st_len);
                to_cli->end += st_len;
            }
            consume(frames, bel ? bel_len : st_len);
            *held_until = 0;
            if (reply) return true;
            continue;
        }
        if ((bel || st) && !force) {
            if (!*held_until) *held_until = now_ms() + 15;
            return false;
        }
        if (!pane_room) break;
        size_t forward = 1;
        const unsigned char *next_esc = memchr(p + 1, 27, n - 1);
        if (*p != 27) forward = next_esc ? (size_t)(next_esc - p) : n;
        if (forward > pane_room) forward = pane_room;
        memcpy(to_pane->data + to_pane->end, p, forward);
        to_pane->end += forward;
        pane_room -= forward;
        consume(frames, forward);
        *held_until = 0;
    }
    return false;
}

static void send_child_signal(pid_t child, int master, int sig) {
    if (master < 0) {
        kill(child, sig);
        return;
    }
    pid_t foreground = tcgetpgrp(master);
    // The inner PTY can still report a departed foreground group. Only
    // signal a distinct group with a visible leader in this CLI's session.
    if (foreground > 1 && foreground != child
        && getsid(foreground) == child && getpgid(foreground) == foreground) kill(-foreground, sig);
    if (kill(-child, sig) < 0 && errno == ESRCH) kill(child, sig);
}

typedef struct {
    unsigned char *offset;
    size_t remaining;
} Decoder;

typedef struct {
    char **argv, **env_keys, **env_values;
    char *cwd;
    uint32_t argc, envc;
} Launch;

static bool take_u32(Decoder *d, uint32_t *result) {
    if (d->remaining < 4) return false;
    const unsigned char *p = d->offset;
    *result = (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
    d->offset += 4;
    d->remaining -= 4;
    return true;
}

static char *take_string(Decoder *d) {
    uint32_t len;
    if (!take_u32(d, &len) || len > d->remaining || memchr(d->offset, 0, len)) return NULL;
    char *value = malloc((size_t)len + 1);
    if (!value) return NULL;
    memcpy(value, d->offset, len);
    value[len] = 0;
    d->offset += len;
    d->remaining -= len;
    return value;
}

static bool read_launch(int fd, Launch *out) {
    unsigned char *data = malloc(MAX_LAUNCH + 1);
    if (!data) return false;
    size_t n = 0;
    for (;;) {
        ssize_t length = read(fd, data + n, MAX_LAUNCH + 1 - n);
        if (length == 0) break;
        if (length < 0 && errno == EINTR) continue;
        if (length < 0 || n + (size_t)length > MAX_LAUNCH) {
            if (length < 0) perror("botmux-psr: launch descriptor");
            free(data);
            return false;
        }
        n += (size_t)length;
    }
    Decoder d = {data, n};
    uint32_t magic;
    bool okay = take_u32(&d, &magic) && magic == 0x31525350
        && take_u32(&d, &out->argc) && out->argc > 0 && out->argc <= 2048
        && take_u32(&d, &out->envc) && out->envc <= 256 && (out->cwd = take_string(&d)) && out->cwd[0] == '/';
    if (okay) {
        out->argv = calloc(out->argc + 1, sizeof *out->argv);
        out->env_keys = calloc(out->envc + 1, sizeof *out->env_keys);
        out->env_values = calloc(out->envc + 1, sizeof *out->env_values);
        okay = out->argv && out->env_keys && out->env_values;
    }
    for (size_t i = 0; okay && i < out->argc; ++i) okay = (out->argv[i] = take_string(&d)) != NULL;
    for (size_t i = 0; okay && i < out->envc; ++i) {
        okay = (out->env_keys[i] = take_string(&d)) && out->env_keys[i][0] && !strchr(out->env_keys[i], '=')
            && (out->env_values[i] = take_string(&d));
    }
    free(data);
    return okay && *out->argv[0] && !d.remaining;
}

static void free_launch(Launch *launch) {
    for (size_t i = 0; i < launch->argc; ++i) free(launch->argv[i]);
    for (size_t i = 0; i < launch->envc; ++i) {
        free(launch->env_keys[i]);
        free(launch->env_values[i]);
    }
    free(launch->argv);
    free(launch->env_keys);
    free(launch->env_values);
    free(launch->cwd);
}

static void exec_payload(const Launch *launch, const sigset_t *original_mask, bool set_term) {
    for (size_t i = 0; i < launch->envc; ++i) {
        if (setenv(launch->env_keys[i], launch->env_values[i], 1) < 0) _exit(126);
    }
    const char *term = getenv("TERM");
    if (set_term && (!term || !*term) && setenv("TERM", "xterm-256color", 1) < 0) _exit(126);
    if (chdir(launch->cwd) < 0) { perror("botmux-psr: payload cwd"); _exit(126); }
    for (size_t i = 0; i < sizeof watched / sizeof watched[0]; ++i) signal(watched[i], SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
    sigprocmask(SIG_SETMASK, original_mask, NULL);
    execvp(launch->argv[0], launch->argv);
    perror("botmux-psr: payload exec");
    _exit(127);
}

static void begin_shutdown(pid_t child, int master, int sig, int64_t *kill_at) {
    send_child_signal(child, master, sig);
    if (!*kill_at) *kill_at = now_ms() + 5000;
}

int main(int argc, char **argv) {
    if (argc != 4 || strcmp(argv[0], "botmux-program-status-relay-native-v1") != 0
        || strcmp(argv[1], "__program-status-relay") != 0) return 126;
    Launch launch = {0};
    struct stat stream;
    bool have_plan = fstat(STDERR_FILENO, &stream) == 0 && S_ISSOCK(stream.st_mode) && read_launch(STDERR_FILENO, &launch);
    if (dup2(STDOUT_FILENO, STDERR_FILENO) < 0) return 126;
    if (!have_plan) {
        fprintf(stderr, "botmux-psr: invalid handoff\n");
        return 126;
    }

    sigset_t watched_mask, original_mask;
    int pipes[2];
    if (install_signals(&watched_mask, &original_mask, pipes) < 0) {
        perror("botmux-psr: signal setup");
        return 126;
    }
    struct termios saved, raw;
    bool configured = tcgetattr(STDIN_FILENO, &saved) == 0;
    if (configured) {
        raw = saved;
        cfmakeraw(&raw);
        if (tcsetattr(STDIN_FILENO, TCSANOW, &raw) < 0) configured = false;
    }
    struct winsize size = pane_size();
    struct termios inner = inner_termios();
    int master = -1;
    pid_t parent = getpid();
    pid_t child = forkpty(&master, NULL, &inner, &size);
    bool has_inner = child >= 0;
    if (!has_inner) {
        if (configured) tcsetattr(STDIN_FILENO, TCSANOW, &saved);
        configured = false;
        master = -1;
        fprintf(stderr, "[botmux-psr] inner PTY unavailable; running directly\n");
        // Keep the pane's verified relay identity and one child even in
        // fail-open mode, as the JavaScript relay does.
        child = fork();
        if (child < 0) { perror("botmux-psr: direct launch"); return 127; }
    }
    if (child == 0) {
        close(pipes[0]);
        close(pipes[1]);
#ifdef __linux__
        prctl(PR_SET_PDEATHSIG, SIGHUP);
        if (getppid() != parent) _exit(129);
#else
        (void)parent;
#endif
        exec_payload(&launch, &original_mask, has_inner);
    }

    free_launch(&launch);
    const int fd_in = STDIN_FILENO, fd_out = STDOUT_FILENO;
    int in_flags = has_inner ? fcntl(fd_in, F_GETFL) : -1;
    int out_flags = has_inner ? fcntl(fd_out, F_GETFL) : -1;
    int master_flags = has_inner ? fcntl(master, F_GETFL) : -1;
    bool pane_gone = false, master_done = !has_inner, barrier = false;
    bool child_exited = false;
    int status = 0;
    int64_t held_until = 0, kill_at = 0, abort_at = 0, drain_until = 0;
    Queue frames = {0}, to_pane = {0}, to_cli = {0};
    if (has_inner && (master_flags < 0 || in_flags < 0 || out_flags < 0
        || fcntl(master, F_SETFL, master_flags | O_NONBLOCK) < 0
        || fcntl(fd_in, F_SETFL, in_flags | O_NONBLOCK) < 0
        || fcntl(fd_out, F_SETFL, out_flags | O_NONBLOCK) < 0)) {
        pane_gone = true;
        begin_shutdown(child, master, SIGHUP, &kill_at);
    }
    sigprocmask(SIG_SETMASK, &original_mask, NULL);

    for (;;) {
        int signals = collect_signals(&watched_mask, pipes[0]);
        if (has_inner && (signals & (1 << 1))) {
            size = pane_size();
            ioctl(master, TIOCSWINSZ, &size);
        }
        for (size_t i = 2; i < sizeof watched / sizeof watched[0]; ++i) {
            if (signals & (1 << i)) begin_shutdown(child, master, watched[i], &kill_at);
        }
        if (!child_exited) {
            siginfo_t info = {0};
            if (waitid(P_PID, (id_t)child, &info, WEXITED | WNOHANG | WNOWAIT) == 0 && info.si_pid == child) {
                // Keep the leader's PID pinned until the output drain ends.
                // A pane close during the drain can still own live jobs.
                child_exited = true;
                drain_until = now_ms() + 1000;
            }
        }
        int64_t now = now_ms();
        if (kill_at && now >= kill_at && !child_exited) {
            send_child_signal(child, master, SIGKILL);
            kill_at = 0;
            abort_at = now + 2000;
        }
        if (abort_at && now >= abort_at && !child_exited) break;
        if (child_exited && (pane_gone || now >= drain_until || (master_done && !available(&frames) && !available(&to_pane)))) break;

        if (!pane_gone && (!barrier || !available(&to_cli) || master_done || child_exited)) {
            barrier = scan(&frames, &to_pane, &to_cli, master_done || (held_until && now >= held_until), !master_done && !child_exited, &held_until);
        }
        short in_events = !pane_gone && !master_done && !child_exited && !barrier && room(&to_cli) ? POLLIN : 0;
        short out_events = !pane_gone && available(&to_pane) ? POLLOUT : 0;
        short master_events = 0;
        if (!master_done && ((!pane_gone && !barrier && room(&frames)) || (pane_gone && !child_exited))) master_events |= POLLIN;
        if (!master_done && !child_exited && available(&to_cli)) master_events |= POLLOUT;
        struct pollfd fds[] = {
            {pipes[0], POLLIN, 0},
            {in_events ? fd_in : -1, in_events, 0},
            {out_events ? fd_out : -1, out_events, 0},
            {master_events ? master : -1, master_events, 0},
        };
        int ms = -1;
        // Keep an expired hold for scan() to force forwarding when the pane
        // next has room, but only a future hold can wake poll().
        int64_t probe_deadline = !pane_gone && held_until > now ? held_until : 0;
        int64_t deadlines[] = { probe_deadline, child_exited ? drain_until : kill_at, child_exited ? 0 : abort_at };
        for (size_t i = 0; i < sizeof deadlines / sizeof deadlines[0]; ++i) {
            if (!deadlines[i]) continue;
            int64_t remaining = deadlines[i] - now;
            if (remaining < 0) remaining = 0;
            if (ms < 0 || remaining < ms) ms = (int)remaining;
        }
        if (poll(fds, 4, ms) < 0) {
            if (errno == EINTR) continue;
            pane_gone = true;
            if (!child_exited) begin_shutdown(child, master, SIGHUP, &kill_at);
        }
        if ((fds[1].revents && read_queue(fd_in, &to_cli) < 0)
            || (fds[2].revents && write_queue(fd_out, &to_pane) < 0)) {
            pane_gone = true;
            if (!child_exited) begin_shutdown(child, master, SIGHUP, &kill_at);
        }
        if ((fds[3].revents & POLLOUT) && write_queue(master, &to_cli) < 0) master_done = true;
        if (fds[3].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) {
            if (pane_gone) frames.start = frames.end = 0;
            int got = read_queue(master, &frames);
            if (got < 0) master_done = true;
            if (got > 0) held_until = 0;
        }
    }
    bool reaped = false;
    if (child_exited) {
        // Check the last drain iteration's signals before releasing the group
        // leader. Normal exits keep the existing behavior for background jobs.
        int signals = collect_signals(&watched_mask, pipes[0]);
        if (kill_at || abort_at || pane_gone || (signals >> 2)) send_child_signal(child, master, SIGKILL);
        pid_t waited;
        do { waited = waitpid(child, &status, 0); } while (waited < 0 && errno == EINTR);
        reaped = waited == child;
    }
    if (has_inner) close(master);
    if (in_flags >= 0) fcntl(fd_in, F_SETFL, in_flags);
    if (out_flags >= 0) fcntl(fd_out, F_SETFL, out_flags);
    if (configured && !pane_gone) tcsetattr(fd_in, TCSANOW, &saved);
    if (!reaped) return 137;
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
