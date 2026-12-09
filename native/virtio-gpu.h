/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef NATIVE_VIRTIO_GPU_H
#define NATIVE_VIRTIO_GPU_H
#include <stdint.h>
struct w2c_unkernel;
uint32_t w2c_unkernel_wasm_driver_virtio_init(struct w2c_unkernel *h, uint32_t dev);
uint64_t w2c_unkernel_wasm_driver_virtio_features(struct w2c_unkernel *h, uint32_t dev);
uint32_t w2c_unkernel_wasm_driver_virtio_set_features(struct w2c_unkernel *h, uint32_t dev, uint64_t f);
void w2c_unkernel_wasm_driver_virtio_config(struct w2c_unkernel *h, uint32_t dev, uint32_t offset, uint64_t buffer, uint32_t size, uint32_t write);
void w2c_unkernel_wasm_driver_virtio_status(struct w2c_unkernel *h, uint32_t dev, uint32_t value);
uint32_t w2c_unkernel_wasm_driver_virtio_queue_max(struct w2c_unkernel *h, uint32_t dev, uint32_t q);
uint32_t w2c_unkernel_wasm_driver_virtio_queue_set(struct w2c_unkernel *h, uint32_t dev, uint32_t q, uint32_t count, uint64_t desc, uint64_t avail, uint64_t used);
uint32_t w2c_unkernel_wasm_driver_virtio_interrupt(struct w2c_unkernel *h, uint32_t dev);
void w2c_unkernel_wasm_driver_virtio_notify(struct w2c_unkernel *h, uint32_t dev, uint32_t q);
#endif
