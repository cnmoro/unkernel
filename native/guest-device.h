/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef NATIVE_GUEST_DEVICE_H
#define NATIVE_GUEST_DEVICE_H
#include <stdint.h>
void *native_guest_range(uint64_t offset, uint64_t size);
void native_device_lock(void);
void native_device_unlock(void);
void native_device_irq(uint32_t mask);
void native_gpu_poll(void);
#endif
