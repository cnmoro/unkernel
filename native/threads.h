/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef KW_NATIVE_THREADS_H
#define KW_NATIVE_THREADS_H
#include <stdint.h>
int native_thread_start(void (*entry)(void *), void *argument);
void native_device_lock(void);
void native_device_unlock(void);
#endif
