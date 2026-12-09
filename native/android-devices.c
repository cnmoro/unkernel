/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * Android-kernel imports absent from the Debian ABI. Optional devices are
 * explicitly unavailable until their native backends are implemented. This
 * permits kernel/CPU validation; it does not provide an Android desktop. */
#include "kernel.h"

u32 w2c_unkernel_wasm_driver_virtio_init(struct w2c_unkernel *h, u32 dev) {return 0;}
u64 w2c_unkernel_wasm_driver_virtio_features(struct w2c_unkernel *h, u32 dev) {return 0;}
u32 w2c_unkernel_wasm_driver_virtio_set_features(struct w2c_unkernel *h, u32 dev, u64 features) {return (u32)-19;}
void w2c_unkernel_wasm_driver_virtio_config(struct w2c_unkernel *h, u32 dev, u32 offset, u64 buffer, u32 size, u32 write) {}
void w2c_unkernel_wasm_driver_virtio_status(struct w2c_unkernel *h, u32 dev, u32 status) {}
u32 w2c_unkernel_wasm_driver_virtio_queue_max(struct w2c_unkernel *h, u32 dev, u32 queue) {return 0;}
u32 w2c_unkernel_wasm_driver_virtio_queue_set(struct w2c_unkernel *h, u32 dev, u32 queue, u32 count, u64 desc, u64 avail, u64 used) {return (u32)-19;}
u32 w2c_unkernel_wasm_driver_virtio_interrupt(struct w2c_unkernel *h, u32 dev) {return 0;}
void w2c_unkernel_wasm_driver_virtio_notify(struct w2c_unkernel *h, u32 dev, u32 queue) {}

u32 w2c_unkernel_wasm_driver_serial_init(struct w2c_unkernel *h) {return 0;}
void w2c_unkernel_wasm_driver_serial_set_signals(struct w2c_unkernel *h, u32 port, u32 signals) {}
u32 w2c_unkernel_wasm_driver_serial_status(struct w2c_unkernel *h, u32 port) {return 0;}
u32 w2c_unkernel_wasm_driver_serial_read(struct w2c_unkernel *h, u32 port, u64 buffer, u32 length) {return (u32)-19;}
u32 w2c_unkernel_wasm_driver_serial_write(struct w2c_unkernel *h, u32 port, u64 buffer, u32 length) {return (u32)-19;}
u32 w2c_unkernel_wasm_driver_serial_open(struct w2c_unkernel *h, u32 port) {return (u32)-19;}
void w2c_unkernel_wasm_driver_serial_close(struct w2c_unkernel *h, u32 port) {}
void w2c_unkernel_wasm_driver_serial_config(struct w2c_unkernel *h, u32 port, u32 flags, u32 baud) {}

u32 w2c_unkernel_wasm_driver_usb_init(struct w2c_unkernel *h) {return 0;}
u32 w2c_unkernel_wasm_driver_usb_port(struct w2c_unkernel *h, u32 port) {return 0;}
void w2c_unkernel_wasm_driver_usb_cancel(struct w2c_unkernel *h, u32 id) {}
u32 w2c_unkernel_wasm_driver_usb_port_op(struct w2c_unkernel *h, u32 port, u32 operation) {return (u32)-19;}
u32 w2c_unkernel_wasm_driver_usb_reap(struct w2c_unkernel *h, u64 buffer, u32 length) {return 0;}
u32 w2c_unkernel_wasm_driver_usb_changed(struct w2c_unkernel *h) {return 0;}
u32 w2c_unkernel_wasm_driver_usb_submit(struct w2c_unkernel *h, u64 request) {return (u32)-19;}

u64 w2c_unkernel_wasm_driver_camera_init(struct w2c_unkernel *h) {return (u64)-19;}
u64 w2c_unkernel_wasm_driver_camera_frame(struct w2c_unkernel *h, u64 planes, u64 lengths, u64 sequence, u64 timestamp) {return (u64)-19;}
void w2c_unkernel_wasm_driver_camera_stream(struct w2c_unkernel *h, u32 a, u32 b, u32 c, u32 d, u32 e, u32 f, u32 g) {}
void w2c_unkernel_wasm_driver_sound_capture_event(struct w2c_unkernel *h, u32 a, u32 b, u32 c, u32 d) {}
u64 w2c_unkernel_wasm_driver_sound_read(struct w2c_unkernel *h, u64 buffer, u64 length) {return (u64)-19;}
