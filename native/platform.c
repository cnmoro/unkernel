/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#define _GNU_SOURCE
#include "platform.h"
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winioctl.h>
#include <bcrypt.h>
#include <mmsystem.h>
#include <io.h>
#include <fcntl.h>
#include <sys/stat.h>
static HANDLE input, output;
static DWORD in_mode, out_mode;
static int restore_in, restore_out, fast_timer;
static INIT_ONCE clock_once = INIT_ONCE_STATIC_INIT;
static LARGE_INTEGER clock_frequency;
static BOOL CALLBACK initialize_clock(PINIT_ONCE once, PVOID parameter, PVOID *context) {
    return QueryPerformanceFrequency(&clock_frequency);
}
uint64_t native_clock(int realtime) {
    if (realtime) {
        FILETIME ft; GetSystemTimePreciseAsFileTime(&ft);
        uint64_t ticks = ((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
        return (ticks - 116444736000000000ULL) * 100;
    }
    InitOnceExecuteOnce(&clock_once, initialize_clock, NULL, NULL);
    LARGE_INTEGER n; QueryPerformanceCounter(&n);
    return (n.QuadPart / clock_frequency.QuadPart) * 1000000000ULL + (n.QuadPart % clock_frequency.QuadPart) * 1000000000ULL / clock_frequency.QuadPart;
}
int native_random(void *out, size_t len) {
    while (len) { ULONG n = len > 1048576 ? 1048576 : (ULONG)len;
        if (BCryptGenRandom(NULL, out, n, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return -1;
        out = (char *)out + n; len -= n;
    } return 0;
}
void native_console_open(void) {
    /* Guest scheduling and display I/O request millisecond waits. Windows'
       default coarse tick can multiply each of those waits. Scope the finer
       resolution to the running VM and release it on clean exit. */
    fast_timer = timeBeginPeriod(1) == TIMERR_NOERROR;
    input = GetStdHandle(STD_INPUT_HANDLE); output = GetStdHandle(STD_OUTPUT_HANDLE);
    restore_in = GetConsoleMode(input, &in_mode);
    restore_out = GetConsoleMode(output, &out_mode);
    if (restore_in) SetConsoleMode(input, (in_mode & ~(ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT | ENABLE_PROCESSED_INPUT)) | ENABLE_VIRTUAL_TERMINAL_INPUT);
    if (restore_out) SetConsoleMode(output, out_mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
    _setmode(0, _O_BINARY); _setmode(1, _O_BINARY); _setmode(2, _O_BINARY);
}
void native_console_close(void) {
    if (fast_timer) {timeEndPeriod(1); fast_timer = 0;}
    if (restore_in) SetConsoleMode(input, in_mode);
    if (restore_out) SetConsoleMode(output, out_mode);
}
int native_input_ready(void) {
    DWORD n = 0;
    if (!restore_in) return PeekNamedPipe(input, NULL, 0, NULL, &n, NULL) && n;
    INPUT_RECORD rec;
    while (PeekConsoleInputW(input, &rec, 1, &n) && n) {
        if (rec.EventType == KEY_EVENT && rec.Event.KeyEvent.bKeyDown) return 1;
        ReadConsoleInputW(input, &rec, 1, &n);
    }
    return 0;
}
int64_t native_console_read(void *buf, size_t len) {
    if (!native_input_ready()) { errno = EAGAIN; return -1; }
    DWORD n; if (!ReadFile(input, buf, (DWORD)len, &n, NULL)) return -1; return n;
}
int64_t native_console_write(int fd, const void *buf, size_t len) { return _write(fd, buf, (unsigned)len); }
void native_wait(int ms) { Sleep(ms); }
uint32_t native_console_size(void) {
    CONSOLE_SCREEN_BUFFER_INFO i;
    return GetConsoleScreenBufferInfo(output, &i) ? ((uint32_t)(i.srWindow.Bottom - i.srWindow.Top + 1) << 16) | (i.srWindow.Right - i.srWindow.Left + 1) : (24u << 16) | 80;
}
static wchar_t *wide(const char *path) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
    if (!n) return NULL;
    wchar_t *p = malloc(n * sizeof(*p));
    if (p) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, p, n);
    return p;
}
FILE *native_initrd_open(const char *path) {
    wchar_t *p = wide(path); if (!p) return NULL;
    FILE *f = _wfopen(p, L"rb"); free(p); return f;
}
int native_disk_open(const char *path, int ro, uint64_t *size) {
    wchar_t *p = wide(path); if (!p) return -1;
    HANDLE h = CreateFileW(p, ro ? GENERIC_READ : GENERIC_READ | GENERIC_WRITE,
        ro ? FILE_SHARE_READ : 0, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL); free(p);
    if (h == INVALID_HANDLE_VALUE) { errno = EACCES; return -1; }
    LARGE_INTEGER n;
    if (GetFileType(h) != FILE_TYPE_DISK || !GetFileSizeEx(h, &n) || n.QuadPart < 512 || n.QuadPart % 512) { CloseHandle(h); errno = EINVAL; return -1; }
    int fd = _open_osfhandle((intptr_t)h, _O_BINARY | (ro ? _O_RDONLY : _O_RDWR));
    if (fd < 0) { CloseHandle(h); return -1; }
    *size = n.QuadPart; return fd;
}
int64_t native_disk_read(int fd, void *buf, size_t len, uint64_t offset) { if (_lseeki64(fd, offset, SEEK_SET) < 0) return -1; return _read(fd, buf, (unsigned)len); }
int64_t native_disk_write(int fd, const void *buf, size_t len, uint64_t offset) { if (_lseeki64(fd, offset, SEEK_SET) < 0) return -1; return _write(fd, buf, (unsigned)len); }
int native_disk_flush(int fd) { return _commit(fd); }
static int sparse_handle(HANDLE h) {
    DWORD returned;
    if (!DeviceIoControl(h, FSCTL_SET_SPARSE, NULL, 0, NULL, 0, &returned, NULL)) {errno = ENOTSUP; return -1;}
    return 0;
}
int native_disk_discard(int fd, uint64_t offset, uint64_t length) {
    if (offset > INT64_MAX || length > INT64_MAX - offset) {errno = EINVAL; return -1;}
    if (!length) return 0;
    HANDLE h = (HANDLE)_get_osfhandle(fd);
    if (sparse_handle(h)) return -1;
    FILE_ZERO_DATA_INFORMATION range;
    range.FileOffset.QuadPart = offset; range.BeyondFinalZero.QuadPart = offset + length;
    DWORD returned;
    if (DeviceIoControl(h, FSCTL_SET_ZERO_DATA, &range, sizeof(range), NULL, 0, &returned, NULL)) return 0;
    DWORD error = GetLastError();
    errno = error == ERROR_INVALID_FUNCTION || error == ERROR_NOT_SUPPORTED ? ENOTSUP : EIO;
    return -1;
}
int native_sparse_file(const char *path) {
    wchar_t *p = wide(path); if (!p) return -1;
    HANDLE h = CreateFileW(p, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL); free(p);
    if (h == INVALID_HANDLE_VALUE) {errno = EACCES; return -1;}
    int result = GetFileType(h) == FILE_TYPE_DISK ? sparse_handle(h) : -1;
    CloseHandle(h); return result;
}
int native_disk_resize(int fd, uint64_t size) {
    HANDLE h = (HANDLE)_get_osfhandle(fd); LARGE_INTEGER end; end.QuadPart = size;
    if (sparse_handle(h)) return -1;
    if (!SetFilePointerEx(h, end, NULL, FILE_BEGIN) || !SetEndOfFile(h)) {errno = ENOSPC; return -1;}
    return 0;
}
void native_disk_close(int fd) { _close(fd); }
int native_file_size(FILE *file, uint64_t *size) { struct _stati64 s; if (_fstati64(_fileno(file), &s) || s.st_size < 1) return -1; *size = s.st_size; return 0; }
static VOID WINAPI fiber_entry(void *entry) { ((void (*)(void))entry)(); abort(); }
void native_context_initial(struct native_context *ctx) { ctx->impl = ConvertThreadToFiberEx(NULL, FIBER_FLAG_FLOAT_SWITCH); if (!ctx->impl) abort(); }
void native_context_create(struct native_context *ctx, void (*entry)(void)) { ctx->impl = CreateFiberEx(65536, 2 * 1024 * 1024, FIBER_FLAG_FLOAT_SWITCH, fiber_entry, (void *)entry); if (!ctx->impl) abort(); }
void native_context_switch(struct native_context *from, struct native_context *to) { SwitchToFiber(to->impl); }
void native_context_jump(struct native_context *to) { SwitchToFiber(to->impl); abort(); }
void native_context_free(struct native_context *ctx) { DeleteFiber(ctx->impl); }
#else
#include <fcntl.h>
#include <poll.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <termios.h>
#include <time.h>
#if !defined(__APPLE__) || !defined(__aarch64__)
#include <ucontext.h>
#endif
#include <unistd.h>
#ifdef __linux__
#include <sys/random.h>
#endif
static struct termios saved_term;
static int saved_flags = -1, restore_term, input_eof;
uint64_t native_clock(int realtime) {
    struct timespec t; clock_gettime(realtime ? CLOCK_REALTIME : CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000000 + t.tv_nsec;
}
int native_random(void *out, size_t len) {
#ifdef __linux__
    size_t done = 0;
    while (done < len) { ssize_t n = getrandom((char *)out + done, len - done, 0); if (n < 0 && errno == EINTR) continue; if (n <= 0) return -1; done += n; }
#else
    arc4random_buf(out, len);
#endif
    return 0;
}
void native_console_open(void) {
    saved_flags = fcntl(0, F_GETFL);
    if (saved_flags >= 0) fcntl(0, F_SETFL, saved_flags | O_NONBLOCK);
    if (!tcgetattr(0, &saved_term)) { struct termios t = saved_term; cfmakeraw(&t); restore_term = 1; tcsetattr(0, TCSANOW, &t); }
}
void native_console_close(void) {
    if (restore_term) tcsetattr(0, TCSANOW, &saved_term);
    if (saved_flags >= 0) fcntl(0, F_SETFL, saved_flags);
}
int native_input_ready(void) { struct pollfd p = { .fd = 0, .events = POLLIN }; return !input_eof && poll(&p, 1, 0) > 0 && (p.revents & (POLLIN | POLLHUP)); }
int64_t native_console_read(void *buf, size_t len) { ssize_t n = read(0, buf, len); if (!n && len) input_eof = 1; return n; }
int64_t native_console_write(int fd, const void *buf, size_t len) { return write(fd, buf, len); }
void native_wait(int ms) { struct pollfd p = {.fd = input_eof ? -1 : 0, .events = POLLIN}; poll(&p, 1, ms); }
uint32_t native_console_size(void) { struct winsize s; return ioctl(0, TIOCGWINSZ, &s) == 0 ? ((uint32_t)s.ws_row << 16) | s.ws_col : (24u << 16) | 80; }
int native_disk_open(const char *path, int ro, uint64_t *size) {
    int fd = open(path, (ro ? O_RDONLY : O_RDWR) | O_CLOEXEC); if (fd < 0) return -1;
    struct stat s;
    if (flock(fd, (ro ? LOCK_SH : LOCK_EX) | LOCK_NB) || fstat(fd, &s) || !S_ISREG(s.st_mode) || s.st_size < 512 || s.st_size % 512) { int e = errno ? errno : EINVAL; close(fd); errno = e; return -1; }
    *size = s.st_size; return fd;
}
int64_t native_disk_read(int fd, void *buf, size_t len, uint64_t offset) { return pread(fd, buf, len, offset); }
int64_t native_disk_write(int fd, const void *buf, size_t len, uint64_t offset) { return pwrite(fd, buf, len, offset); }
int native_disk_flush(int fd) { return fsync(fd); }
int native_disk_discard(int fd, uint64_t offset, uint64_t length) {
    if (offset > INT64_MAX || length > INT64_MAX - offset) {errno = EINVAL; return -1;}
    if (!length) return 0;
#if defined(__linux__)
    return fallocate(fd, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, offset, length);
#elif defined(__APPLE__)
    fpunchhole_t range = {.fp_offset = offset, .fp_length = length};
    return fcntl(fd, F_PUNCHHOLE, &range);
#else
    errno = ENOTSUP; return -1;
#endif
}
FILE *native_initrd_open(const char *path) { return fopen(path, "rb"); }
int native_disk_resize(int fd, uint64_t size) { return ftruncate(fd, size); }
int native_sparse_file(const char *path) {return 0; /* POSIX files support holes through truncate/write. */}
void native_disk_close(int fd) { close(fd); }
int native_file_size(FILE *file, uint64_t *size) { struct stat s; if (fstat(fileno(file), &s) || s.st_size < 1) return -1; *size = s.st_size; return 0; }
#if defined(__APPLE__) && defined(__aarch64__)
struct context_impl { uint64_t regs[24]; void *allocation; size_t size; };
extern void native_arm64_switch(uint64_t *from, uint64_t *to);
void native_context_initial(struct native_context *ctx) { ctx->impl = calloc(1, sizeof(struct context_impl)); if (!ctx->impl) abort(); }
void native_context_create(struct native_context *ctx, void (*entry)(void)) {
    native_context_initial(ctx); struct context_impl *c = ctx->impl;
    size_t page = sysconf(_SC_PAGESIZE), stack = 2 * 1024 * 1024;
    c->size = stack + 2 * page;
    c->allocation = mmap(NULL, c->size, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (c->allocation == MAP_FAILED || mprotect((char *)c->allocation + page, stack, PROT_READ | PROT_WRITE)) abort();
    c->regs[11] = (uintptr_t)entry;
    c->regs[12] = (uintptr_t)c->allocation + page + stack;
}
void native_context_switch(struct native_context *from, struct native_context *to) { native_arm64_switch(((struct context_impl *)from->impl)->regs, ((struct context_impl *)to->impl)->regs); }
void native_context_jump(struct native_context *to) { uint64_t discard[24]; native_arm64_switch(discard, ((struct context_impl *)to->impl)->regs); abort(); }
void native_context_free(struct native_context *ctx) { struct context_impl *c = ctx->impl; if (c->allocation) munmap(c->allocation, c->size); free(c); }
#else
struct context_impl { ucontext_t context; void *allocation; size_t size; };
void native_context_initial(struct native_context *ctx) { ctx->impl = calloc(1, sizeof(struct context_impl)); if (!ctx->impl) abort(); }
void native_context_create(struct native_context *ctx, void (*entry)(void)) {
    native_context_initial(ctx); struct context_impl *c = ctx->impl;
    size_t page = sysconf(_SC_PAGESIZE), stack = 2 * 1024 * 1024;
    c->size = stack + 2 * page;
    c->allocation = mmap(NULL, c->size, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (c->allocation == MAP_FAILED || mprotect((char *)c->allocation + page, stack, PROT_READ | PROT_WRITE)) abort();
    if (getcontext(&c->context)) abort();
    c->context.uc_stack.ss_sp = (char *)c->allocation + page; c->context.uc_stack.ss_size = stack;
    makecontext(&c->context, entry, 0);
}
void native_context_switch(struct native_context *from, struct native_context *to) { if (swapcontext(&((struct context_impl *)from->impl)->context, &((struct context_impl *)to->impl)->context)) abort(); }
void native_context_jump(struct native_context *to) { setcontext(&((struct context_impl *)to->impl)->context); abort(); }
void native_context_free(struct native_context *ctx) { struct context_impl *c = ctx->impl; if (c->allocation) munmap(c->allocation, c->size); free(c); }
#endif
#endif
