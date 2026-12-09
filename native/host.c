/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * Native host for the ahead-of-time compiled Memory64 kernel. */
#define _GNU_SOURCE
#include "kernel.h"
#include "wasm-rt-impl.h"
#include "wasm-rt-exceptions.h"
#include "platform.h"
#include "bridge.h"
#ifdef KW_NATIVE_ANDROID
#include "guest-device.h"
#endif
#ifdef KW_NATIVE_JIT
#include "jit.h"
static int use_jit;
static _Thread_local int jit_ready;
#endif
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef KW_NATIVE_SMP
#include <stdatomic.h>
#include "threads.h"
typedef wasm_rt_shared_memory_t guest_memory_t;
static _Thread_local unsigned cpu_id;
static unsigned cpu_count = 2;
#define device_lock native_device_lock
#define device_unlock native_device_unlock
#else
typedef wasm_rt_memory_t guest_memory_t;
static unsigned cpu_count = 1;
#define device_lock() ((void)0)
#define device_unlock() ((void)0)
#endif
#ifdef KW_NATIVE_NETWORK
#include "network.h"
#endif

struct w2c_env { guest_memory_t memory; };
struct w2c_unkernel { int unused; };
struct w2c_wasi__snapshot__preview1 { int unused; };
static struct w2c_env env;
static struct w2c_unkernel host;
static struct w2c_wasi__snapshot__preview1 wasi;
static _Thread_local w2c_kernel kernel;
static const char *cmdline = "console=hvc0";
static FILE *initrd;
static uint64_t initrd_size;
static int initrd_open;
static uint64_t deadline;
static volatile sig_atomic_t interrupted;
static struct disk { int fd, ro; uint64_t size; } disks[16];
static unsigned disk_count;

_Noreturn void native_process_exit(int code) {
    // Serialize before entering the CRT's exit lock. Keep device ownership until
    // process termination, so no CPU can poll or write devices being closed.
    device_lock();
    exit(code);
}

static _Noreturn void fatal(const char *msg) { fprintf(stderr, "native: %s\n", msg); native_process_exit(255); }
static void *mem(uint64_t p, uint64_t n) {
    if (p > env.memory.size || n > env.memory.size - p) fatal("guest memory access out of bounds");
    return (void *)(env.memory.data + p);
}
static uint32_t get32(uint64_t p) { uint32_t v; memcpy(&v, mem(p, 4), 4); return v; }
static uint64_t get64(uint64_t p) { uint64_t v; memcpy(&v, mem(p, 8), 8); return v; }
static void put32(uint64_t p, uint32_t v) { memcpy(mem(p, 4), &v, 4); }
static void put64(uint64_t p, uint64_t v) { memcpy(mem(p, 8), &v, 8); }
static uint32_t pending_irqs(void) {
    if (!kernel.w2c_wasm_host_irqs) return 0;
#ifdef KW_NATIVE_SMP
    return atomic_load((_Atomic uint32_t *)mem(kernel.w2c_wasm_host_irqs, 4));
#else
    return get32(kernel.w2c_wasm_host_irqs);
#endif
}
#ifdef KW_NATIVE_ANDROID
void *native_guest_range(uint64_t offset, uint64_t size) {
    return offset <= env.memory.size && size <= env.memory.size - offset ? (void *)(env.memory.data + offset) : NULL;
}
#ifndef KW_NATIVE_SMP
void native_device_lock(void) {device_lock();}
void native_device_unlock(void) {device_unlock();}
#endif
void native_device_irq(uint32_t mask) {
    if (!kernel.w2c_wasm_host_irqs) return;
#ifdef KW_NATIVE_SMP
    atomic_fetch_or((_Atomic uint32_t *)mem(kernel.w2c_wasm_host_irqs, 4), mask);
#else
    put32(kernel.w2c_wasm_host_irqs, get32(kernel.w2c_wasm_host_irqs) | mask);
#endif
}
#endif
#define now_ns native_clock
static void check_stop(void) {
    if (interrupted) native_process_exit(128 + interrupted);
    if (deadline && now_ns(0) >= deadline) { fprintf(stderr, "native: timeout\n"); native_process_exit(124); }
}
static void poll_network(void) {
#ifdef KW_NATIVE_SMP
    if (cpu_id) return;
#endif
    device_lock();
    int bridge_event = bridge_poll();
#ifdef KW_NATIVE_ANDROID
    native_gpu_poll();
    if (bridge_input_count()) native_device_irq(1u << 5);
#endif
    if (bridge_event < 0) {device_unlock(); fatal("desktop bridge disconnected; guest was stopped without a clean shutdown");}
#ifdef KW_NATIVE_SMP
    if (bridge_event > 0 && kernel.w2c_wasm_host_irqs) atomic_fetch_or((_Atomic uint32_t *)mem(kernel.w2c_wasm_host_irqs, 4), 1u << 6);
#else
    if (bridge_event > 0 && kernel.w2c_wasm_host_irqs) put32(kernel.w2c_wasm_host_irqs, get32(kernel.w2c_wasm_host_irqs) | (1u << 6));
#endif
#ifdef KW_NATIVE_NETWORK
    net_poll();
    if (net_take_irq() && kernel.w2c_wasm_host_irqs) {
#ifdef KW_NATIVE_SMP
        atomic_fetch_or((_Atomic uint32_t *)mem(kernel.w2c_wasm_host_irqs, 4), 1u << 2);
#else
        put32(kernel.w2c_wasm_host_irqs, get32(kernel.w2c_wasm_host_irqs) | (1u << 2));
#endif
    }
#endif
    device_unlock();
}
#define input_ready native_input_ready
static void cleanup(void) {
    device_lock();
    int failed = 0;
#ifdef KW_NATIVE_JIT
    if (jit_ready) jit_close();
#endif
    bridge_close();
#ifdef KW_NATIVE_NETWORK
    net_close();
#endif
    native_console_close();
    for (unsigned i = 0; i < disk_count; i++) {
        if (!disks[i].ro && native_disk_flush(disks[i].fd)) { perror("native: final disk flush"); failed = 1; }
        native_disk_close(disks[i].fd);
    }
    if (failed) { fflush(NULL); _Exit(255); }
}
static void on_signal(int sig) { interrupted = sig; }
guest_memory_t *w2c_env_memory(struct w2c_env *e) { return &e->memory; }

/* A kernel task owns a native stack, while its shadow stack stays in guest RAM.
 * The kernel saves/restores __stack_pointer and current around this import. */
struct task {
    uint64_t id, previous;
    struct native_context context;
    uint32_t depth;
    struct task *next;
};
static _Thread_local struct task *tasks, *running, *retired;
static void reap_task(void) {
    if (!retired) return;
    struct task **p = &tasks;
    while (*p && *p != retired) p = &(*p)->next;
    if (!*p) fatal("retired task missing");
    *p = retired->next;
    native_context_free(&retired->context);
    free(retired); retired = NULL;
}
static struct task *find_task(uint64_t id) {
    for (struct task *t = tasks; t; t = t->next) if (t->id == id) return t;
    return NULL;
}
static void task_entry(void) {
    reap_task();
    w2c_kernel_ret_from_fork(&kernel, running->previous, running->id);
    fatal("ret_from_fork returned");
}
u64 w2c_unkernel_wasm_switch_to(struct w2c_unkernel *h, u64 prev, u64 next, u32 fresh, u32 dead) {
    check_stop();
    if (!running) {
        running = calloc(1, sizeof(*running));
        if (!running) fatal("allocating initial task");
        running->id = prev; running->next = tasks; tasks = running;
        native_context_initial(&running->context);
    }
    if (running->id != prev) fatal("task switch identity mismatch");
    struct task *from = running, *to = find_task(next);
    if (fresh) {
        if (to) { retired = to; reap_task(); }
        to = calloc(1, sizeof(*to));
        if (!to) fatal("allocating task");
        to->id = next; to->next = tasks; tasks = to;
        native_context_create(&to->context, task_entry);
    }
    if (!to || to == from) fatal("invalid task switch");
    to->previous = prev;
    from->depth = wasm_rt_call_stack_depth;
    wasm_rt_call_stack_depth = to->depth;
    running = to;
    if (dead) {
        retired = from;
        native_context_jump(&to->context);
        fatal("setcontext failed");
    }
    native_context_switch(&from->context, &to->context);
    reap_task();
    return running->previous;
}

#ifdef KW_NATIVE_SMP
struct secondary {unsigned id; uint64_t idle;};
static void secondary_entry(void *argument) {
    struct secondary s = *(struct secondary *)argument; free(argument); cpu_id = s.id;
    wasm_rt_init();
    int trap = wasm_rt_impl_try();
    if (trap) {fprintf(stderr, "native: CPU %u trapped: %s\n", cpu_id, wasm_rt_strerror(trap)); native_process_exit(254);}
    wasm2c_kernel_instantiate(&kernel, &env, &host, &wasi);
#ifdef KW_NATIVE_JIT
    if (use_jit) {
        if (jit_open(&env.memory, w2c_kernel_0x5F_indirect_function_table(&kernel))) fatal("secondary JIT initialization failed");
        jit_ready = 1;
    }
#endif
    w2c_kernel_kw_secondary_entry(&kernel, s.idle);
    fatal("secondary kernel entry returned");
}
u32 w2c_unkernel_wasm_cpu_count(struct w2c_unkernel *h) {return cpu_count;}
u32 w2c_unkernel_wasm_cpu_start(struct w2c_unkernel *h, u32 id, u64 idle) {
    if (!id || id >= cpu_count || get32(kernel.w2c_0x5F_wasm_init_memory_flag) != 2) return (u32)-22;
    struct secondary *s = malloc(sizeof(*s)); if (!s) return (u32)-12;
    *s = (struct secondary){id, idle};
    if (native_thread_start(secondary_entry, s)) {free(s); return (u32)-12;} return 0;
}
u64 w2c_unkernel_wasm_init_flag(struct w2c_unkernel *h) {return kernel.w2c_0x5F_wasm_init_memory_flag;}
void w2c_unkernel_wasm_stack_drop(struct w2c_unkernel *h, u64 id) {
    struct task *t = find_task(id);
    if (!t) return;
    if (t == running) fatal("cannot discard the running task stack");
    reap_task(); retired = t; reap_task();
}
#endif

u32 w2c_wasi__snapshot__preview1_args_sizes_get(struct w2c_wasi__snapshot__preview1 *w, u32 argc, u32 size) {
    put32(argc, 2); put32(size, 8 + strlen(cmdline) + 1); return 0;
}
u32 w2c_wasi__snapshot__preview1_args_get(struct w2c_wasi__snapshot__preview1 *w, u32 argv, u32 buf) {
    put32(argv, buf); memcpy(mem(buf, 8), "vmlinux", 8);
    put32(argv + 4, buf + 8); memcpy(mem((uint64_t)buf + 8, strlen(cmdline) + 1), cmdline, strlen(cmdline) + 1); return 0;
}
u32 w2c_wasi__snapshot__preview1_clock_time_get(struct w2c_wasi__snapshot__preview1 *w, u32 id, u64 precision, u32 out) {
    check_stop(); poll_network(); if (id > 3) return 28; put64(out, now_ns(id == 0)); return 0;
}
u32 w2c_wasi__snapshot__preview1_random_get(struct w2c_wasi__snapshot__preview1 *w, u32 buf, u32 len) {
    return native_random(mem(buf, len), len) ? 29 : 0;
}
u32 w2c_wasi__snapshot__preview1_fd_write(struct w2c_wasi__snapshot__preview1 *w, u32 fd, u32 iov, u32 count, u32 out) {
    if (fd != 1 && fd != 2) return 8;
    uint64_t total = 0;
    for (uint32_t i = 0; i < count; i++) {
        uint64_t v = (uint64_t)iov + i * 8ULL; uint32_t p = get32(v), n = get32(v + 4);
        size_t done = 0; uint8_t *bytes = mem(p, n);
        while (done < n) { int64_t got = native_console_write(fd, bytes + done, n - done); if (got < 0 && errno == EINTR) continue; if (got <= 0) return 29; done += got; }
        total += n;
    }
    if (total > UINT32_MAX) return 28;
    put32(out, total); return 0;
}
u32 w2c_wasi__snapshot__preview1_fd_read(struct w2c_wasi__snapshot__preview1 *w, u32 fd, u32 iov, u32 count, u32 out) {
    if (fd != 0 && !(fd == 4 && initrd_open)) return 8;
    uint64_t total = 0;
    for (uint32_t i = 0; i < count; i++) {
        uint64_t v = (uint64_t)iov + i * 8ULL; uint32_t p = get32(v), n = get32(v + 4);
        uint8_t *bytes = mem(p, n); int64_t got;
        if (fd == 4) { got = fread(bytes, 1, n, initrd); if (ferror(initrd)) return 29; }
        else {
            if (!input_ready()) break;
            got = native_console_read(bytes, n);
            if (got < 0 && (errno == EAGAIN || errno == EINTR)) break;
        }
        if (got < 0) return 29;
        total += got; if ((uint32_t)got < n) break;
    }
    if (total > UINT32_MAX) return 28;
    put32(out, total); return fd == 0 && !total && count ? 6 : 0;
}
u32 w2c_wasi__snapshot__preview1_fd_close(struct w2c_wasi__snapshot__preview1 *w, u32 fd) {
    if (fd != 4 || !initrd_open) return 8; initrd_open = 0; return 0;
}
u32 w2c_wasi__snapshot__preview1_fd_prestat_get(struct w2c_wasi__snapshot__preview1 *w, u32 fd, u32 out) {
    if (fd != 3) return 8; put32(out, 0); put32(out + 4, 1); return 0;
}
u32 w2c_wasi__snapshot__preview1_fd_filestat_get(struct w2c_wasi__snapshot__preview1 *w, u32 fd, u32 out) {
    if (fd > 4 || (fd == 4 && !initrd_open)) return 8;
    memset(mem(out, 64), 0, 64); *(uint8_t *)mem((uint64_t)out + 16, 1) = fd == 4 ? 4 : fd == 3 ? 3 : 2;
    put64((uint64_t)out + 24, 1); if (fd == 4) put64((uint64_t)out + 32, initrd_size); return 0;
}
u32 w2c_wasi__snapshot__preview1_path_open(struct w2c_wasi__snapshot__preview1 *w, u32 dir, u32 flags, u32 path, u32 len, u32 oflags, u64 rights, u64 inherit, u32 fdflags, u32 out) {
    if (dir != 3) return 8;
    if (oflags & 9) return 69;
    if (!initrd || len != 6 || memcmp(mem(path, len), "initrd", 6)) return 44;
    if (initrd_open) return 28;
    rewind(initrd); initrd_open = 1; put32(out, 4); return 0;
}
u32 w2c_wasi__snapshot__preview1_poll_oneoff(struct w2c_wasi__snapshot__preview1 *w, u32 in, u32 out, u32 count, u32 nevents) {
    if (!count || count > 64) return 28;
    uint64_t ends[64];
    mem(in, (uint64_t)count * 48); mem(out, (uint64_t)count * 32);
    for (uint32_t i = 0; i < count; i++) {
        uint64_t p = (uint64_t)in + i * 48ULL;
        ends[i] = get64(p + 24);
        if (!(*(uint8_t *)mem(p + 40, 1) & 1)) ends[i] += now_ns(get32(p + 16) == 0);
    }
    for (;;) {
        check_stop(); poll_network(); uint32_t n = 0; int wait_ms = 20;
#ifdef _WIN32
        /* The UI socket is polled, not part of the kernel's atomic-wait wake
           set. Sleeping for a full idle tick delays incoming input and vsock
           credit acknowledgments. Bound that delay in interactive sessions;
           timeBeginPeriod in platform.c makes this a real millisecond wait. */
        if (bridge_ready()) wait_ms = 1;
#endif
        for (uint32_t i = 0; i < count; i++) {
            uint64_t p = (uint64_t)in + i * 48ULL;
            uint8_t tag = *(uint8_t *)mem(p + 8, 1); int ready = 0, error = 0;
            if (tag == 0) {
                uint64_t now = now_ns(get32(p + 16) == 0);
                ready = now >= ends[i];
                if (!ready && (ends[i] - now) / 1000000 < (uint64_t)wait_ms) wait_ms = (int)((ends[i] - now + 999999) / 1000000);
            } else if (tag == 1 && get32(p + 16) == 0) ready = input_ready();
            else { ready = 1; error = 8; }
            if (!ready) continue;
            uint64_t e = (uint64_t)out + n++ * 32ULL;
            memset(mem(e, 32), 0, 32); put64(e, get64(p));
            *(uint8_t *)mem(e + 8, 1) = error; *(uint8_t *)mem(e + 10, 1) = tag;
            if (tag == 1 && !error) put64(e + 16, 1);
        }
        if (n || pending_irqs()) { put32(nevents, n); return 0; }
#ifdef KW_NATIVE_SMP
        if (kernel.w2c_wasm_host_irqs)
            kw_native_atomic_wait(&env.memory, kernel.w2c_wasm_host_irqs, 0, (uint64_t)wait_ms * 1000000, 4);
        else native_wait(wait_ms);
#else
        native_wait(wait_ms);
#endif
    }
}
u32 w2c_wasi__snapshot__preview1_sched_yield(struct w2c_wasi__snapshot__preview1 *w) { check_stop(); poll_network(); return 0; }
void w2c_wasi__snapshot__preview1_proc_exit(struct w2c_wasi__snapshot__preview1 *w, u32 code) { fprintf(stderr, "native: guest exit %u\n", code); native_process_exit(code <= 255 ? code : 255); }

u32 w2c_unkernel_kw_host_jit_caps(struct w2c_unkernel *h) {
#ifdef KW_NATIVE_JIT
    return jit_ready ? 49
#ifdef KW_NATIVE_SMP
        + 8 /* shared memory */
#endif
        : 0; /* available + generic instruction table + SIMD */
#else
    return 0;
#endif
}
u32 w2c_unkernel_kw_host_jit_compile(struct w2c_unkernel *h, u64 p, u64 n, u32 slot, u32 flags) {
#ifdef KW_NATIVE_JIT
    if (jit_ready) return jit_compile(mem(p, n), n, slot);
#endif
    return (uint32_t)-38;
}
void w2c_unkernel_kw_host_jit_free(struct w2c_unkernel *h, u32 slot) {
#ifdef KW_NATIVE_JIT
    if (jit_ready) jit_free(slot);
#endif
}
u32 w2c_unkernel_wasm_driver_console_size(struct w2c_unkernel *h) {
    return native_console_size();
}
void w2c_unkernel_wasm_dump_stacktrace(struct w2c_unkernel *h, u64 p, u64 n) { if (n) *(uint8_t *)mem(p, 1) = 0; }
u32 w2c_unkernel_wasm_snapshot_point(struct w2c_unkernel *h, u32 result, u64 blocker, u64 map, u64 bits) { return (uint32_t)-38; }
u32 w2c_unkernel_wasm_driver_block_info(struct w2c_unkernel *h, u32 dev, u64 info) {
    if (dev >= disk_count) return (uint32_t)-19;
    put64(info, disks[dev].size); put32(info + 8, disks[dev].ro ? 1 : 6); put32(info + 12, 512); return 0;
}
u64 w2c_unkernel_wasm_driver_block_reap(struct w2c_unkernel *h) { return 0; }
static u32 block_submit(u64 req) {
    mem(req, 32); uint32_t dev = get32(req), op = get32(req + 4), count = get32(req + 24);
    uint64_t sector = get64(req + 8), bytes = get64(req + 16);
    if (dev >= disk_count) return (uint32_t)-19;
    struct disk *d = &disks[dev];
    if (op == 2) return d->ro || !native_disk_flush(d->fd) ? 0 : (uint32_t)-5;
    if (op != 0 && op != 1 && op != 3) return (uint32_t)-95;
    if (op && d->ro) return (uint32_t)-30;
    if (sector > UINT64_MAX / 512) return (uint32_t)-5;
    uint64_t offset = sector * 512, total = 0;
    if (offset > d->size || bytes > d->size - offset || count > 65536) return (uint32_t)-5;
    if (op == 3) {
        if (count || offset % 512 || bytes % 512) return (uint32_t)-5;
        if (!native_disk_discard(d->fd, offset, bytes)) return 0;
        return errno == ENOTSUP || errno == EOPNOTSUPP ? (uint32_t)-95 : (uint32_t)-5;
    }
    mem(req + 32, (uint64_t)count * 16);
    for (uint32_t i = 0; i < count; i++) {
        uint64_t seg = req + 32 + i * 16ULL, p = get64(seg), len = get64(seg + 8);
        if (len > bytes - total) return (uint32_t)-5;
        uint8_t *buf = mem(p, len); uint64_t done = 0;
        while (done < len) {
            size_t amount = len - done > 0x1000000 ? 0x1000000 : (size_t)(len - done);
            int64_t n = op ? native_disk_write(d->fd, buf + done, amount, offset + total + done) : native_disk_read(d->fd, buf + done, amount, offset + total + done);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) return (uint32_t)-5;
            done += n;
        }
        total += len;
    }
    return total == bytes ? 0 : (uint32_t)-5;
}

/* Optional devices stay absent until their native backends are implemented. */
u64 w2c_unkernel_wasm_driver_fb_init(struct w2c_unkernel *h) { return (uint64_t)-19; }
u32 w2c_unkernel_wasm_driver_fb_mode(struct w2c_unkernel *h) { return 0; }
u32 w2c_unkernel_wasm_driver_fb_attach(struct w2c_unkernel *h, u64 p, u32 w, u32 ht, u32 stride, u32 format) { return 0; }
#ifdef KW_NATIVE_ANDROID
u64 w2c_unkernel_wasm_driver_input_init(struct w2c_unkernel *h) { return bridge_ready() ? 0 : (uint64_t)-19; }
u64 w2c_unkernel_wasm_driver_input_read(struct w2c_unkernel *h, u64 p, u64 n) {
    if (n > 4096) n = 4096;
    device_lock(); uint32_t read = bridge_input_read(mem(p, n * 12), n); device_unlock(); return read;
}
#else
u64 w2c_unkernel_wasm_driver_input_init(struct w2c_unkernel *h) { return (uint64_t)-19; }
u64 w2c_unkernel_wasm_driver_input_read(struct w2c_unkernel *h, u64 p, u64 n) { return 0; }
#endif
void w2c_unkernel_wasm_driver_input_state(struct w2c_unkernel *h, u32 state) {}
u32 w2c_unkernel_wasm_driver_block_submit(struct w2c_unkernel *h, u64 req) {
    device_lock(); u32 result = block_submit(req); device_unlock(); return result;
}
#ifdef KW_NATIVE_NETWORK
u64 w2c_unkernel_wasm_driver_net_init(struct w2c_unkernel *h, u64 p) {
    memcpy(mem(p, 6), net_mac(), 6); return 0;
}
u64 w2c_unkernel_wasm_driver_net_recv(struct w2c_unkernel *h, u64 p, u64 n) { device_lock(); u64 result = net_receive(mem(p, n), n); device_unlock(); return result; }
u64 w2c_unkernel_wasm_driver_net_rx_len(struct w2c_unkernel *h) { device_lock(); u64 result = net_rx_size(); device_unlock(); return result; }
u64 w2c_unkernel_wasm_driver_net_send(struct w2c_unkernel *h, u64 p, u64 n) { device_lock(); u64 result = net_send(mem(p, n), n) ? (uint64_t)-5 : n; device_unlock(); return result; }
#else
u64 w2c_unkernel_wasm_driver_net_init(struct w2c_unkernel *h, u64 p) { device_lock(); u64 result = (uint64_t)-19; device_unlock(); return result; }
u64 w2c_unkernel_wasm_driver_net_recv(struct w2c_unkernel *h, u64 p, u64 n) { device_lock(); u64 result = 0; device_unlock(); return result; }
u64 w2c_unkernel_wasm_driver_net_rx_len(struct w2c_unkernel *h) { device_lock(); u64 result = 0; device_unlock(); return result; }
u64 w2c_unkernel_wasm_driver_net_send(struct w2c_unkernel *h, u64 p, u64 n) { device_lock(); u64 result = (uint64_t)-19; device_unlock(); return result; }
#endif
u32 w2c_unkernel_wasm_driver_shm_init(struct w2c_unkernel *h, u32 n) { return (uint32_t)-19; }
void w2c_unkernel_wasm_driver_shm_attach(struct w2c_unkernel *h, u32 id, u32 a, u32 b, u64 p, u64 n, u32 flags) {}
void w2c_unkernel_wasm_driver_shm_detach(struct w2c_unkernel *h, u32 id) {}
void w2c_unkernel_wasm_driver_shm_reply(struct w2c_unkernel *h, u32 id, u32 status) {}
u32 w2c_unkernel_wasm_driver_shm_request(struct w2c_unkernel *h, u64 p, u32 n) { return 0; }
#ifdef KW_NATIVE_ANDROID
static uint32_t audio_rate, audio_channels, audio_format;
static int audio_playing;
u64 w2c_unkernel_wasm_driver_sound_init(struct w2c_unkernel *h) {return bridge_ready() ? 48000 : (uint64_t)-19;}
void w2c_unkernel_wasm_driver_sound_event(struct w2c_unkernel *h, u32 event, u32 rate, u32 channels, u32 format) {
    device_lock();
    if (event == 2) {
        audio_rate = audio_channels = audio_format = 0;
        if (rate >= 8000 && rate <= 48000 && channels >= 1 && channels <= 2 && (format == 1 || format == 2)) {audio_rate = rate; audio_channels = channels; audio_format = format;}
    }
    if (event == 3) audio_playing = 1;
    if (event == 0 || event == 4) audio_playing = 0;
    bridge_audio(event, rate, channels, format, NULL, 0);
    device_unlock();
}
u64 w2c_unkernel_wasm_driver_sound_write(struct w2c_unkernel *h, u64 p, u64 n) {
    device_lock();
    if (audio_playing && audio_rate && n <= 65536) bridge_audio(5, audio_rate, audio_channels, audio_format, mem(p, n), n);
    device_unlock(); return 0; /* the renderer owns its bounded playback delay */
}
#else
u64 w2c_unkernel_wasm_driver_sound_init(struct w2c_unkernel *h) { return (uint64_t)-19; }
void w2c_unkernel_wasm_driver_sound_event(struct w2c_unkernel *h, u32 a, u32 b, u32 c, u32 d) {}
u64 w2c_unkernel_wasm_driver_sound_write(struct w2c_unkernel *h, u64 p, u64 n) { return (uint64_t)-19; }
#endif
u32 w2c_unkernel_wasm_driver_vsock_init(struct w2c_unkernel *h, u32 a, u32 b) { device_lock(); u32 result = bridge_init(a, b); device_unlock(); return result; }
u32 w2c_unkernel_wasm_driver_vsock_keep(struct w2c_unkernel *h, u32 a, u32 b) { device_lock(); u32 result = 0; device_unlock(); return result; }
u32 w2c_unkernel_wasm_driver_vsock_recv(struct w2c_unkernel *h, u64 p, u32 n) { device_lock(); u32 result = bridge_receive(p ? mem(p, n) : NULL, n); device_unlock(); return result; }
u32 w2c_unkernel_wasm_driver_vsock_rx_len(struct w2c_unkernel *h) { device_lock(); u32 result = bridge_rx_size(); device_unlock(); return result; }
u32 w2c_unkernel_wasm_driver_vsock_send(struct w2c_unkernel *h, u64 a, u64 b, u32 c) { device_lock(); u32 result = bridge_send(mem(a, 44), mem(b, c), c); device_unlock(); return result; }

static uint64_t number(const char *s) {
    char *end; errno = 0; unsigned long long n = strtoull(s, &end, 10);
    if (errno || !*s || *s == '-' || *end) fatal("invalid numeric argument"); return n;
}
static void open_disk(const char *path, int ro) {
    if (disk_count == 16) fatal("too many disks");
    uint64_t size; int fd = native_disk_open(path, ro, &size);
    if (fd < 0) { perror(path); native_process_exit(1); }
    disks[disk_count++] = (struct disk){fd, ro, size};
}
static int native_main(int argc, char **argv) {
    uint64_t max_mib = wasm2c_kernel_max_env_memory / 16;
    if (max_mib > 262144) max_mib = 262144;
    if (argc == 2 && !strcmp(argv[1], "--features")) {
        printf("{\"guest\":\"%s\",\"jit\":%s,\"maxCpus\":%u,\"maxMemoryMiB\":%" PRIu64 ",\"tap\":%s}\n",
#ifdef KW_NATIVE_ANDROID
            "android",
#else
            "debian",
#endif
#ifdef KW_NATIVE_JIT
            "true",
#else
            "false",
#endif
#ifdef KW_NATIVE_SMP
            16u,
#else
            1u,
#endif
            max_mib,
#if defined(_WIN32) && defined(KW_NATIVE_NETWORK)
            "true"
#else
            "false"
#endif
            );
        return 0;
    }
#ifdef KW_NATIVE_ANDROID
    fprintf(stderr, "native: Android experimental software graphics and PCM playback\n");
#endif
    uint64_t mib = 512, seconds = 0, grow_gib = 0; const char *initrd_path = NULL, *grow_path = NULL, *sparse_path = NULL;
    const char *tap = NULL;
    const char **forwards = calloc((size_t)argc, sizeof(*forwards));
    int forward_count = 0;
    if (!forwards) fatal("cannot allocate arguments");
    atexit(cleanup);
    for (int i = 1; i < argc; i++) {
#ifdef KW_NATIVE_JIT
        if (!strcmp(argv[i], "--jit")) {use_jit = 1; continue;}
        if (!strcmp(argv[i], "--no-jit")) {use_jit = 0; continue;}
#endif
        if (!strcmp(argv[i], "--help")) {
            puts("unkernel-native --initrd FILE [--memory MiB] [--cpus N] [--append CMDLINE] [--disk-ro FILE] [--disk FILE] [--timeout SECONDS] [--forward HOST:GUEST] [--tap {GUID} (Windows)] [--bridge PORT]\nunkernel-native --grow-disk FILE --size-gib N\nDisks are attached in argument order. Forward syntax has no spaces and binds only loopback. Multiple CPUs require an SMP build. Interpreter is the default. JIT-enabled builds accept --jit and --no-jit."); return 0;
        }
        if (i + 1 >= argc) fatal("missing option value");
        const char *key = argv[i++], *value = argv[i];
        if (!strcmp(key, "--memory")) mib = number(value);
        else if (!strcmp(key, "--cpus")) { uint64_t n = number(value); if (!n || n > 16) fatal("CPU count must be 1..16"); cpu_count = n; }
        else if (!strcmp(key, "--grow-disk")) grow_path = value;
        else if (!strcmp(key, "--sparse-file")) sparse_path = value;
        else if (!strcmp(key, "--size-gib")) grow_gib = number(value);
        else if (!strcmp(key, "--timeout")) seconds = number(value);
        else if (!strcmp(key, "--append")) cmdline = value;
        else if (!strcmp(key, "--initrd")) initrd_path = value;
        else if (!strcmp(key, "--bridge")) { uint64_t port = number(value); if (port > 65535 || bridge_open(port, getenv("KW_NATIVE_BRIDGE_TOKEN"))) fatal("cannot connect authenticated desktop bridge"); }
        else if (!strcmp(key, "--disk")) open_disk(value, 0);
        else if (!strcmp(key, "--disk-ro")) open_disk(value, 1);
#ifdef KW_NATIVE_NETWORK
#ifdef _WIN32
        else if (!strcmp(key, "--tap")) {if (tap) fatal("specify only one TAP adapter"); tap = value;}
#endif
        else if (!strcmp(key, "--forward")) {
            unsigned hp, gp; char extra;
            if (sscanf(value, "%u:%u%c", &hp, &gp, &extra) != 2 || !hp || hp > 65535 || !gp || gp > 65535) fatal("invalid loopback port forward");
            forwards[forward_count++] = value;
        }
#endif
        else fatal("unknown option; use --help");
    }
    if (sparse_path) {
        if (argc != 3) fatal("use --sparse-file FILE alone");
        if (native_sparse_file(sparse_path)) {perror("sparse file (choose a filesystem supporting sparse files, such as NTFS)"); return 1;}
        return 0;
    }
    if (grow_path || grow_gib) {
        if (!grow_path || !grow_gib || grow_gib > 1024 || disk_count || initrd_path) fatal("use --grow-disk FILE --size-gib N (1..1024), without boot options");
        uint64_t size; int fd = native_disk_open(grow_path, 0, &size);
        if (fd < 0) { perror(grow_path); return 1; }
        uint64_t target = grow_gib << 30;
        if (target < size) { native_disk_close(fd); fatal("disk shrinking is not supported"); }
        int failed = native_disk_resize(fd, target) || native_disk_flush(fd);
        native_disk_close(fd);
        if (failed) { perror("grow disk"); return 1; }
        printf("Disk capacity: %" PRIu64 " bytes; boot with kw.growdata=1 to grow ext4\n", target); return 0;
    }
#ifdef KW_NATIVE_NETWORK
    if (tap && forward_count) fatal("TAP uses the LAN directly; --forward requires NAT");
    if (net_open(tap)) fatal("cannot initialize network; check TAP installation, adapter selection and permissions");
    for (int i = 0; i < forward_count; i++) {
        unsigned hp, gp; sscanf(forwards[i], "%u:%u", &hp, &gp);
        if (net_forward(hp, gp)) fatal("unavailable loopback port forward");
    }
#endif
    free(forwards);
    if (sizeof(void *) != 8 || !wasm2c_kernel_is64_env_memory) fatal("64-bit host and Memory64 kernel required");
    char *native_cmdline = malloc(strlen(cmdline) + 13);
    if (!native_cmdline) fatal("cannot allocate command line");
    snprintf(native_cmdline, strlen(cmdline) + 13, "kw.native=1 %s", cmdline);
    cmdline = native_cmdline;
#ifndef KW_NATIVE_SMP
    if (cpu_count != 1) fatal("multiple CPUs require an SMP runtime build");
#endif
    if (mib < 128 || mib > max_mib || seconds > 86400) fatal("memory or timeout outside supported range");
    if (initrd_path) {
        initrd = native_initrd_open(initrd_path); if (!initrd) { perror(initrd_path); return 1; }
        if (native_file_size(initrd, &initrd_size)) fatal("invalid initrd");
    }
    signal(SIGINT, on_signal); signal(SIGTERM, on_signal);
#ifndef _WIN32
    signal(SIGPIPE, SIG_IGN);
#endif
    native_console_open();
    wasm_rt_init();
#ifdef KW_NATIVE_SMP
    wasm_rt_allocate_memory_shared(&env.memory, mib * 16, mib * 16, true, 65536);
#ifdef KW_NATIVE_JIT
    if (use_jit && jit_shared_memory(&env.memory)) fatal("cannot allocate shared native JIT memory");
#endif
#else
    wasm_rt_allocate_memory(&env.memory, mib * 16, mib * 16, true, 65536);
#endif
    if (!env.memory.data) fatal("cannot allocate guest memory");
    fprintf(stderr, "native: AOT kernel, %" PRIu64 " MiB, %u CPU(s)\n", mib, cpu_count);
    int trap = wasm_rt_impl_try();
    if (trap) { fprintf(stderr, "native: trap: %s\n", wasm_rt_strerror(trap)); native_process_exit(254); }
    wasm2c_kernel_instantiate(&kernel, &env, &host, &wasi);
#ifdef KW_NATIVE_JIT
    if (use_jit) {
        if (jit_open(&env.memory, w2c_kernel_0x5F_indirect_function_table(&kernel))) fatal("native JIT initialization failed");
        jit_ready = 1;
        fprintf(stderr, "native: Cranelift CPU JIT enabled\n");
    }
#endif
    if (seconds) deadline = now_ns(0) + seconds * 1000000000;
    w2c_kernel_0x5Fstart(&kernel);
    fatal("kernel entry returned");
}

#ifdef _WIN32
/* Windows supplies UTF-16 paths. Convert once so every host backend receives
 * UTF-8, including filenames outside the active ANSI code page. */
int wmain(int argc, wchar_t **wide_argv) {
    char **argv = calloc((size_t)argc + 1, sizeof(*argv));
    if (!argv) return 255;
    for (int i = 0; i < argc; i++) {
        int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide_argv[i], -1, NULL, 0, NULL, NULL);
        if (!size || !(argv[i] = malloc(size)) || !WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide_argv[i], -1, argv[i], size, NULL, NULL)) return 255;
    }
    int result = native_main(argc, argv);
    for (int i = 0; i < argc; i++) free(argv[i]); free(argv);
    native_process_exit(result);
}
#else
int main(int argc, char **argv) { native_process_exit(native_main(argc, argv)); }
#endif
