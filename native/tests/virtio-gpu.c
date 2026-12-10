/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#include "virtio-gpu.h"
#include "guest-device.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <stdint.h>
static uint8_t memory[65536];
static uint32_t irq, width, height;
static uint8_t pixels[16];
static uint16_t available;
void *native_guest_range(uint64_t p, uint64_t size) {
    if (p >= (UINT64_C(1) << 32)) p -= UINT64_C(1) << 32;
    return p <= sizeof(memory) && size <= sizeof(memory) - p ? memory + p : NULL;
}
void native_device_lock(void) {}
void native_device_unlock(void) {}
void native_device_irq(uint32_t mask) {irq |= mask;}
uint64_t native_clock(int realtime) {static uint64_t now; return now += UINT64_C(1000000000);}
int bridge_ready(void) {return 1;}
int bridge_frame(const uint8_t *rgba, uint32_t w, uint32_t h, uint32_t sequence) {
    width = w; height = h; memcpy(pixels, rgba, 16); return 0;
}
static void put16(size_t p, uint16_t n) {memcpy(memory + p, &n, 2);}
static void put32(size_t p, uint32_t n) {memcpy(memory + p, &n, 4);}
static void put64(size_t p, uint64_t n) {memcpy(memory + p, &n, 8);}
static uint32_t get32(size_t p) {uint32_t n; memcpy(&n, memory + p, 4); return n;}
static void submit(uint32_t size, uint32_t expected) {
    put64(0x100, 0x1000); put32(0x108, size); put16(0x10c, 1); put16(0x10e, 1);
    put64(0x110, 0x2000); put32(0x118, 408); put16(0x11c, 2); put16(0x11e, 0);
    put16(0x204 + (available % 16) * 2, 0); put16(0x202, ++available);
    w2c_unkernel_wasm_driver_virtio_notify(NULL, 0, 0);
    assert(get32(0x2000) == expected);
    uint16_t used; memcpy(&used, memory + 0x302, 2); assert(used == available);
    assert(irq & (1u << 10)); assert(w2c_unkernel_wasm_driver_virtio_interrupt(NULL, 0) == 1);
    assert(w2c_unkernel_wasm_driver_virtio_interrupt(NULL, 0) == 0); irq = 0;
}
static void start(uint32_t type) {memset(memory + 0x1000, 0, 128); put32(0x1000, type);}
int main(void) {
    assert(w2c_unkernel_wasm_driver_virtio_init(NULL, 0) == 16);
    assert(w2c_unkernel_wasm_driver_virtio_init(NULL, 1) == 0);
    assert(w2c_unkernel_wasm_driver_virtio_set_features(NULL, 0, 1) == (uint32_t)-22);
    assert(w2c_unkernel_wasm_driver_virtio_queue_set(NULL, 0, 0, 16, 0x101, 0x200, 0x300) == (uint32_t)-22);
    assert(w2c_unkernel_wasm_driver_virtio_queue_set(NULL, 0, 0, 16, 0x100, 0x200, 0x300) == 0);
    w2c_unkernel_wasm_driver_virtio_status(NULL, 0, 4);
    start(0x100); put32(0x1004, 1); put64(0x1008, UINT64_C(0x1234567812345678)); submit(24, 0x1101);
    assert(get32(0x2020) == 480 && get32(0x2024) == 800); assert(!memcmp(memory + 0x1008, memory + 0x2008, 8));
    start(0x101); put32(0x1018, 42); put32(0x101c, 67); put32(0x1020, 2); put32(0x1024, 2); submit(40, 0x1100);
    start(0x106); put32(0x1018, 42); put32(0x101c, 2);
    put64(0x1020, (UINT64_C(1) << 32) + 0x4000); put32(0x1028, 8);
    put64(0x1030, (UINT64_C(1) << 32) + 0x5000); put32(0x1038, 8); submit(64, 0x1100);
    const uint8_t expected[16] = {255,0,0,255,0,255,0,255,0,0,255,255,255,255,255,255};
    memcpy(memory + 0x4000, expected, 8); memcpy(memory + 0x5000, expected + 8, 8);
    start(0x103); put32(0x1020, 2); put32(0x1024, 2); put32(0x102c, 42); submit(48, 0x1100);
    native_gpu_poll(); assert(width == 2 && height == 2); assert(!memcmp(pixels, expected, 16));
    // Invalid rectangles and truncated commands must leave the scanout intact.
    start(0x105); put32(0x1018, 2); put32(0x1020, 1); put32(0x1024, 1); put32(0x1030, 42); submit(56, 0x1205);
    start(0x103); submit(8, 0x1205);
    // Guest blobs preserve the compositor's RGBA format and padded row pitch.
    assert(w2c_unkernel_wasm_driver_virtio_features(NULL, 0) & (1u << 3));
    start(0x10c); put32(0x1018, 43); put32(0x101c, 1); put32(0x1020, 2); put32(0x1024, 1);
    put64(0x1030, 32); put64(0x1038, (UINT64_C(1) << 32) + 0x6000); put32(0x1040, 32); submit(72, 0x1100);
    start(0x105); put32(0x1020, 2); put32(0x1024, 2); put32(0x1030, 43); submit(56, 0x1100);
    put64(0x1028, 33); submit(56, 0x1205);
    memcpy(memory + 0x6004, expected, 8); memcpy(memory + 0x6010, expected + 8, 8);
    start(0x10d); put32(0x1020, 2); put32(0x1024, 2); put32(0x102c, 43);
    put32(0x1030, 2); put32(0x1034, 2); put32(0x1038, 67); put32(0x1040, 12); put32(0x1050, 4); submit(96, 0x1100);
    // Invalid pitch, offset, format and multi-plane data cannot replace scanout.
    put32(0x1040, 4); submit(96, 0x1205); put32(0x1040, 12);
    put32(0x1050, UINT32_MAX); submit(96, 0x1205); put32(0x1050, 4);
    put32(0x1038, 999); submit(96, 0x1205); put32(0x1038, 67);
    put32(0x1044, 12); submit(96, 0x1205); put32(0x1044, 0);
    native_gpu_poll(); assert(width == 2 && height == 2); assert(!memcmp(pixels, expected, 16));
    // Flush reads guest-backed blob pixels, without a TRANSFER_TO_HOST command.
    memory[0x6004] = 12;
    start(0x104); put32(0x1028, 43); submit(48, 0x1100);
    native_gpu_poll(); assert(pixels[0] == 12);
    // A blob may not claim more memory than its backing or use host-only storage.
    start(0x10c); put32(0x1018, 44); put32(0x101c, 1); put32(0x1024, 1); put64(0x1030, 64);
    put64(0x1038, 0x6000); put32(0x1040, 32); submit(72, 0x1205);
    put64(0x1030, 32); put32(0x101c, 2); submit(72, 0x1205);
    // Out-of-memory descriptors stop the queue without touching guest buffers.
    put64(0x100, 65535); put32(0x108, 24); put16(0x204 + (available % 16) * 2, 0); put16(0x202, ++available);
    w2c_unkernel_wasm_driver_virtio_notify(NULL, 0, 0); assert(w2c_unkernel_wasm_driver_virtio_interrupt(NULL, 0) == 2);
    w2c_unkernel_wasm_driver_virtio_status(NULL, 0, 0);
    puts("NATIVE_VIRTIO_GPU_QUEUE_FRAME_BOUNDS_PASS");
    return 0;
}
