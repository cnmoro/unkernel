/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#include "threads.h"
#include <stdlib.h>
struct start {void (*entry)(void *); void *argument;};
/* A fatal guest access may exit while this CPU already owns the device lock.
 * Keep shutdown reentrant, while other CPUs remain excluded during cleanup. */
static _Thread_local unsigned lock_depth;
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <process.h>
static SRWLOCK device_lock = SRWLOCK_INIT;
void native_device_lock(void) {if (lock_depth++ == 0) AcquireSRWLockExclusive(&device_lock);}
void native_device_unlock(void) {if (--lock_depth == 0) ReleaseSRWLockExclusive(&device_lock);}
static unsigned __stdcall run(void *arg) {struct start s = *(struct start *)arg; free(arg); s.entry(s.argument); return 0;}
int native_thread_start(void (*entry)(void *), void *argument) {
    struct start *s = malloc(sizeof(*s)); if (!s) return -1; *s = (struct start){entry, argument};
    uintptr_t h = _beginthreadex(NULL, 2 * 1024 * 1024, run, s, 0, NULL);
    if (!h) {free(s); return -1;} CloseHandle((HANDLE)h); return 0;
}
#else
#include <pthread.h>
static pthread_mutex_t device_lock = PTHREAD_MUTEX_INITIALIZER;
void native_device_lock(void) {if (lock_depth++ == 0) pthread_mutex_lock(&device_lock);}
void native_device_unlock(void) {if (--lock_depth == 0) pthread_mutex_unlock(&device_lock);}
static void *run(void *arg) {struct start s = *(struct start *)arg; free(arg); s.entry(s.argument); return NULL;}
int native_thread_start(void (*entry)(void *), void *argument) {
    struct start *s = malloc(sizeof(*s)); if (!s) return -1; *s = (struct start){entry, argument};
    pthread_t thread; int rc = pthread_create(&thread, NULL, run, s);
    if (rc) {free(s); return -1;} pthread_detach(thread); return 0;
}
#endif
