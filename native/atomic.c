/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * Wait queues shared by all AOT kernel instances. */
#include "wasm-rt.h"
#include <errno.h>
#include <stdatomic.h>
#ifdef _WIN32
#include <windows.h>
#include "platform.h"
static SRWLOCK lock = SRWLOCK_INIT;
#define LOCK() AcquireSRWLockExclusive(&lock)
#define UNLOCK() ReleaseSRWLockExclusive(&lock)
typedef CONDITION_VARIABLE condition;
#define INIT(c) InitializeConditionVariable(c)
#define SIGNAL(c) WakeConditionVariable(c)
#define DESTROY(c) ((void)0)
#else
#include <pthread.h>
#include <time.h>
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
#define LOCK() pthread_mutex_lock(&lock)
#define UNLOCK() pthread_mutex_unlock(&lock)
typedef pthread_cond_t condition;
#define INIT(c) pthread_cond_init(c, NULL)
#define SIGNAL(c) pthread_cond_signal(c)
#define DESTROY(c) pthread_cond_destroy(c)
#endif
struct waiter {void *address; int notified; condition wake; struct waiter *next;};
static struct waiter *first;
static void *checked(wasm_rt_shared_memory_t *memory, uint64_t address, uint32_t size) {
    if (address % size) wasm_rt_trap(WASM_RT_TRAP_UNALIGNED);
    if (address > memory->size || size > memory->size - address) wasm_rt_trap(WASM_RT_TRAP_OOB);
    return (void *)(memory->data + address);
}
uint32_t kw_native_atomic_wait(wasm_rt_shared_memory_t *memory, uint64_t address, uint64_t value, uint64_t ns, uint32_t size) {
    void *p = checked(memory, address, size);
    struct waiter w = {.address = p};
    LOCK();
    uint64_t actual = size == 4 ? atomic_load((_Atomic uint32_t *)p) : atomic_load((_Atomic uint64_t *)p);
    if (actual != (size == 4 ? (uint32_t)value : value)) {UNLOCK(); return 1;}
    if (!ns) {UNLOCK(); return 2;}
    INIT(&w.wake); w.next = first; first = &w;
#ifdef _WIN32
    uint64_t end = native_clock(0) + ns;
    while (!w.notified) {
        DWORD ms = INFINITE;
        if ((int64_t)ns >= 0) {
            uint64_t now = native_clock(0); if (now >= end) break;
            uint64_t remaining = (end - now + 999999) / 1000000;
            ms = remaining > INFINITE - 1 ? INFINITE - 1 : (DWORD)remaining;
        }
        SleepConditionVariableSRW(&w.wake, &lock, ms, 0);
    }
#else
    struct timespec end; clock_gettime(CLOCK_REALTIME, &end);
    if ((int64_t)ns >= 0) {end.tv_sec += ns / 1000000000; end.tv_nsec += ns % 1000000000; if (end.tv_nsec >= 1000000000) {end.tv_sec++; end.tv_nsec -= 1000000000;}}
    while (!w.notified) {
        int rc = (int64_t)ns < 0 ? pthread_cond_wait(&w.wake, &lock) : pthread_cond_timedwait(&w.wake, &lock, &end);
        if (rc == ETIMEDOUT) break;
    }
#endif
    struct waiter **link = &first; while (*link != &w) link = &(*link)->next; *link = w.next;
    DESTROY(&w.wake); UNLOCK(); return w.notified ? 0 : 2;
}
uint32_t kw_native_atomic_notify(wasm_rt_shared_memory_t *memory, uint64_t address, uint32_t count) {
    void *p = checked(memory, address, 4); uint32_t woke = 0;
    LOCK();
    for (struct waiter *w = first; w && woke < count; w = w->next) {
        if (w->address != p || w->notified) continue;
        w->notified = 1; SIGNAL(&w->wake); woke++;
    }
    UNLOCK(); return woke;
}
static void range(const wasm_rt_shared_memory_t *m, uint64_t p, uint64_t n) {
    if (p > m->size || n > m->size - p) wasm_rt_trap(WASM_RT_TRAP_OOB);
}
void kw_native_memory_fill(wasm_rt_shared_memory_t *m, uint64_t p, uint32_t value, uint64_t n) {
    range(m, p, n);
    for (uint64_t i = 0; i < n; i++) atomic_store_explicit(m->data + p + i, (uint8_t)value, memory_order_relaxed);
}
void kw_native_memory_copy(wasm_rt_shared_memory_t *dst, const wasm_rt_shared_memory_t *src, uint64_t d, uint64_t s, uint64_t n) {
    range(dst, d, n); range(src, s, n);
    if (dst == src && d > s && d - s < n) {
        while (n--) atomic_store_explicit(dst->data + d + n, atomic_load_explicit(src->data + s + n, memory_order_relaxed), memory_order_relaxed);
    } else {
        for (uint64_t i = 0; i < n; i++) atomic_store_explicit(dst->data + d + i, atomic_load_explicit(src->data + s + i, memory_order_relaxed), memory_order_relaxed);
    }
}
void kw_native_memory_init(wasm_rt_shared_memory_t *dst, const uint8_t *src, uint32_t size, uint64_t d, uint32_t s, uint32_t n) {
    range(dst, d, n); if (s > size || n > size - s) wasm_rt_trap(WASM_RT_TRAP_OOB);
    for (uint32_t i = 0; i < n; i++) atomic_store_explicit(dst->data + d + i, src[s + i], memory_order_relaxed);
}
