/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * Native virtio-gpu 2D transport. Mesa in the Android guest supplies software
 * rendering; no virgl/host GPU capabilities are advertised. */
#include "virtio-gpu.h"
#include "guest-device.h"
#include "platform.h"
#include "bridge.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <stdatomic.h>
#define MAX_RESOURCES 256
#define MAX_BYTES (256u * 1024 * 1024)
#define MAX_COMMAND (1024 * 1024)
#define WIDTH 480
#define HEIGHT 800
struct backing { uint64_t address, start; uint32_t length; };
struct resource { uint32_t id, format, width, height, count, stride, offset; uint64_t backing_size, blob_size; struct backing *backing; uint8_t *pixels; };
struct queue { uint32_t count; uint16_t last; uint64_t desc, avail, used; };
static struct resource resources[MAX_RESOURCES], *scanout;
static struct queue queues[2];
static uint32_t status, isr, allocated, sx, sy, sw, sh, sequence;
static uint64_t last_frame;
static int dirty;
static uint8_t frame[1280 * 1280 * 4];
static uint32_t r32(const void *p) {uint32_t n; memcpy(&n, p, 4); return n;}
static uint64_t r64(const void *p) {uint64_t n; memcpy(&n, p, 8); return n;}
static void w32(void *p, uint32_t n) {memcpy(p, &n, 4);}
static struct resource *find(uint32_t id) {for (unsigned i = 0; i < MAX_RESOURCES; i++) if (resources[i].id == id && id) return &resources[i]; return NULL;}
static void release(struct resource *r) {
    if (scanout == r) {scanout = NULL; dirty = 1;}
    if (r->pixels) allocated -= r->width * r->height * 4;
    free(r->pixels); free(r->backing); memset(r, 0, sizeof(*r));
}
static int read_backing(struct resource *r, uint64_t offset, uint8_t *out, size_t size) {
    if (offset > r->backing_size || size > r->backing_size - offset) return -1;
    for (uint32_t i = 0; size && i < r->count; i++) {
        struct backing *b = &r->backing[i];
        if (offset >= b->start + b->length) continue;
        uint64_t skip = offset - b->start;
        size_t take = b->length - skip; if (take > size) take = size;
        void *p = native_guest_range(b->address + skip, take); if (!p) return -1;
        memcpy(out, p, take); out += take; offset += take; size -= take;
    }
    return size ? -1 : 0;
}
static int transfer(struct resource *r, uint32_t x, uint32_t y, uint32_t width, uint32_t height, uint64_t offset) {
    if (x > r->width || width > r->width - x || y > r->height || height > r->height - y) return -1;
    if (!r->pixels) return 0;
    for (uint32_t row = 0; row < height; row++) {
        uint64_t source = offset + (uint64_t)row * r->width * 4;
        if (source < offset || read_backing(r, source, r->pixels + ((size_t)(y + row) * r->width + x) * 4, width * 4)) return -1;
    }
    return 0;
}
static int blob_read(struct resource *r) {
    if (!r->pixels) return 0;
    for (uint32_t y = 0; y < r->height; y++)
        if (read_backing(r, (uint64_t)r->offset + (uint64_t)y * r->stride,
                         r->pixels + (size_t)y * r->width * 4, r->width * 4)) return -1;
    return 0;
}
static uint32_t command(const uint8_t *p, uint32_t size, uint8_t *out) {
    memset(out, 0, 408); uint32_t code = 0x1100, length = 24;
    if (size < 24) {w32(out, 0x1205); return length;}
    uint32_t type = r32(p), id = size >= 28 ? r32(p + 24) : 0;
    struct resource *r = find(id);
#define NEED(n) do {if (size < (n)) {code = 0x1205; goto done;}} while (0)
#define RESOURCE() do {if (!r) {code = 0x1203; goto done;}} while (0)
    switch (type) {
    case 0x100: // GET_DISPLAY_INFO: 16 scanout records
        length = 408; code = 0x1101; w32(out + 32, WIDTH); w32(out + 36, HEIGHT); w32(out + 40, 1); break;
    case 0x101: { // RESOURCE_CREATE_2D
        NEED(40); uint32_t format = r32(p + 28), width = r32(p + 32), height = r32(p + 36);
        if (!id || r) {code = 0x1203; break;}
        if (!(format == 1 || format == 2 || format == 67 || format == 134) || !width || !height || width > 2048 || height > 2048) {code = 0x1205; break;}
        for (unsigned i = 0; i < MAX_RESOURCES; i++) if (!resources[i].id) {r = &resources[i]; break;}
        if (!r) {code = 0x1201; break;}
        *r = (struct resource){.id = id, .format = format, .width = width, .height = height}; break;
    }
    case 0x10c: { // RESOURCE_CREATE_BLOB: guest-backed, no host GPU memory
        NEED(56); uint32_t count = r32(p + 36); uint64_t bytes = r64(p + 48);
        if (!id || r) {code = 0x1203; break;}
        if (r32(p + 28) != 1 || (r32(p + 32) & ~3u) || !bytes || bytes > MAX_BYTES ||
            !count || count > 4096 || count > (size - 56) / 16) {code = 0x1205; break;}
        for (unsigned i = 0; i < MAX_RESOURCES; i++) if (!resources[i].id) {r = &resources[i]; break;}
        if (!r) {code = 0x1201; break;}
        struct backing *blocks = calloc(count, sizeof(*blocks));
        if (!blocks) {code = 0x1201; break;}
        uint64_t total = 0;
        for (uint32_t i = 0; i < count; i++) {
            uint64_t address = r64(p + 56 + i * 16); uint32_t n = r32(p + 64 + i * 16);
            if (!native_guest_range(address, n) || total > UINT64_MAX - n) {free(blocks); code = 0x1205; goto done;}
            blocks[i] = (struct backing){address, total, n}; total += n;
        }
        if (total < bytes) {free(blocks); code = 0x1205; break;}
        *r = (struct resource){.id = id, .count = count, .backing = blocks, .backing_size = total, .blob_size = bytes}; break;
    }
    case 0x10d: { // SET_SCANOUT_BLOB carries the actual framebuffer format/stride
        NEED(96); uint32_t x = r32(p + 24), y = r32(p + 28), width = r32(p + 32), height = r32(p + 36);
        if (r32(p + 40)) {code = 0x1202; break;}
        id = r32(p + 44);
        if (!id || !width || !height) {scanout = NULL; dirty = 1; break;}
        r = find(id); RESOURCE();
        uint32_t fw = r32(p + 48), fh = r32(p + 52), format = r32(p + 56), stride = r32(p + 64), offset = r32(p + 80);
        if (!r->blob_size || !fw || !fh || fw > 2048 || fh > 2048 || width > 1280 || height > 1280 ||
            x > fw || width > fw - x || y > fh || height > fh - y || stride < fw * 4 ||
            !(format == 1 || format == 2 || format == 67 || format == 134) ||
            r32(p + 68) || r32(p + 72) || r32(p + 76) || r32(p + 84) || r32(p + 88) || r32(p + 92) ||
            (uint64_t)offset + (uint64_t)(fh - 1) * stride + fw * 4 > r->blob_size) {code = 0x1205; break;}
        uint32_t bytes = fw * fh * 4, previous = r->pixels ? r->width * r->height * 4 : 0;
        uint8_t *pixels;
        if (bytes > MAX_BYTES - allocated + previous || !(pixels = malloc(bytes))) {code = 0x1201; break;}
        struct resource next = *r;
        next.width = fw; next.height = fh; next.format = format; next.stride = stride; next.offset = offset; next.pixels = pixels;
        if (blob_read(&next)) {free(pixels); code = 0x1205; break;}
        free(r->pixels); allocated = allocated - previous + bytes; *r = next;
        scanout = r; sx = x; sy = y; sw = width; sh = height; dirty = 1; break;
    }
    case 0x102: NEED(32); RESOURCE(); release(r); break;
    case 0x106: { // RESOURCE_ATTACH_BACKING
        NEED(32); RESOURCE(); uint32_t count = r32(p + 28);
        if (count > 4096 || count > (size - 32) / 16) {code = 0x1205; break;}
        struct backing *blocks = calloc(count ? count : 1, sizeof(*blocks));
        if (!blocks) {code = 0x1201; break;}
        uint64_t total = 0;
        for (uint32_t i = 0; i < count; i++) {
            uint64_t address = r64(p + 32 + i * 16); uint32_t n = r32(p + 40 + i * 16);
            if (!native_guest_range(address, n) || total > UINT64_MAX - n) {free(blocks); code = 0x1205; goto done;}
            blocks[i] = (struct backing){address, total, n}; total += n;
        }
        free(r->backing); r->backing = blocks; r->count = count; r->backing_size = total; break;
    }
    case 0x107: NEED(32); RESOURCE(); free(r->backing); r->backing = NULL; r->count = 0; r->backing_size = 0; break;
    case 0x103: { // SET_SCANOUT
        NEED(48); uint32_t x = r32(p + 24), y = r32(p + 28), width = r32(p + 32), height = r32(p + 36);
        if (r32(p + 40)) {code = 0x1202; break;}
        id = r32(p + 44);
        if (!id || !width || !height) {scanout = NULL; dirty = 1; break;}
        r = find(id); RESOURCE();
        if (width > 1280 || height > 1280 || x > r->width || width > r->width - x || y > r->height || height > r->height - y) {code = 0x1205; break;}
        if (!r->pixels) {
            uint32_t n = r->width * r->height * 4;
            if (n > MAX_BYTES - allocated || !(r->pixels = calloc(1, n))) {code = 0x1201; break;}
            allocated += n;
            if (transfer(r, 0, 0, r->width, r->height, 0)) {code = 0x1205; break;}
        }
        scanout = r; sx = x; sy = y; sw = width; sh = height; dirty = 1; break;
    }
    case 0x105: // TRANSFER_TO_HOST_2D
        NEED(56); r = find(r32(p + 48)); RESOURCE();
        // Linux also sends this for dumb buffers allocated as guest blobs.
        // Their pixels are already in shared guest pages; FLUSH reads them.
        if (r->blob_size) {if (r64(p + 40) > r->blob_size) code = 0x1205; break;}
        if (transfer(r, r32(p + 24), r32(p + 28), r32(p + 32), r32(p + 36), r64(p + 40))) code = 0x1205;
        break;
    case 0x104: // RESOURCE_FLUSH
        NEED(48); r = find(r32(p + 40)); RESOURCE();
        if (r->blob_size && blob_read(r)) {code = 0x1205; break;}
        if (scanout == r) dirty = 1; break;
    default: code = 0x1205; break;
    }
done:
    w32(out, code);
    if (r32(p + 4) & 1) {w32(out + 4, r32(p + 4) & 3); memcpy(out + 8, p + 8, 13);}
    return length;
#undef NEED
#undef RESOURCE
}
static void notify(unsigned index) {
    struct queue *q = &queues[index]; if (!q->count || !(status & 4) || (status & 0xc0)) return;
    uint8_t *desc = native_guest_range(q->desc, q->count * 16), *avail = native_guest_range(q->avail, 6 + q->count * 2), *used = native_guest_range(q->used, 6 + q->count * 8);
    if (!desc || !avail || !used) goto broken;
    uint16_t next = atomic_load_explicit((_Atomic uint16_t *)(avail + 2), memory_order_acquire);
    if ((uint16_t)(next - q->last) > q->count) goto broken;
    while (q->last != next) {
        uint16_t head; memcpy(&head, avail + 4 + (q->last % q->count) * 2, 2);
        uint32_t slot = head, count = 0, command_size = 0, writes = 0;
        uint64_t addresses[256]; uint32_t lengths[256];
        uint8_t *request = malloc(MAX_COMMAND); if (!request) goto broken;
        int writing = 0, valid = 1;
        for (;;) {
            if (slot >= q->count || ++count > q->count) {valid = 0; break;}
            uint8_t *d = desc + slot * 16; uint64_t address = r64(d); uint32_t n = r32(d + 8);
            uint16_t flags, following; memcpy(&flags, d + 12, 2); memcpy(&following, d + 14, 2);
            void *data = native_guest_range(address, n);
            if (!data || (flags & ~3)) {valid = 0; break;}
            if (flags & 2) {writing = 1; addresses[writes] = address; lengths[writes++] = n;}
            else {
                if (writing || n > MAX_COMMAND - command_size) {valid = 0; break;}
                memcpy(request + command_size, data, n); command_size += n;
            }
            if (!(flags & 1)) break;
            slot = following;
        }
        if (!valid) {free(request); goto broken;}
        uint8_t answer[408]; uint32_t size = index ? 0 : command(request, command_size, answer), sent = 0;
        free(request);
        for (uint32_t i = 0; i < writes && sent < size; i++) {
            uint32_t n = lengths[i] < size - sent ? lengths[i] : size - sent;
            memcpy(native_guest_range(addresses[i], n), answer + sent, n); sent += n;
        }
        uint16_t old = atomic_load_explicit((_Atomic uint16_t *)(used + 2), memory_order_relaxed);
        w32(used + 4 + (old % q->count) * 8, head); w32(used + 8 + (old % q->count) * 8, sent);
        atomic_store_explicit((_Atomic uint16_t *)(used + 2), (uint16_t)(old + 1), memory_order_release);
        q->last++;
        uint16_t flags; memcpy(&flags, avail, 2);
        if (!(flags & 1)) {isr |= 1; native_device_irq(1u << 10);}
    }
    return;
broken:
    status |= 0x40; memset(queues, 0, sizeof(queues)); isr |= 2; native_device_irq(1u << 10);
    fprintf(stderr, "native gpu: invalid queue; device needs reset\n");
}
void native_gpu_poll(void) {
    if (!dirty || !bridge_ready() || native_clock(0) - last_frame < 50000000) return;
    uint32_t width = scanout ? sw : WIDTH, height = scanout ? sh : HEIGHT;
    if (scanout) {
        for (uint32_t y = 0; y < height; y++) for (uint32_t x = 0; x < width; x++) {
            uint8_t *src = scanout->pixels + ((size_t)(sy + y) * scanout->width + sx + x) * 4;
            uint8_t *dst = frame + ((size_t)y * width + x) * 4;
            int bgra = scanout->format == 1 || scanout->format == 2;
            dst[0] = src[bgra ? 2 : 0]; dst[1] = src[1]; dst[2] = src[bgra ? 0 : 2]; dst[3] = 255;
        }
    } else memset(frame, 0, width * height * 4);
    if (!bridge_frame(frame, width, height, ++sequence)) {dirty = 0; last_frame = native_clock(0);}
}
uint32_t w2c_unkernel_wasm_driver_virtio_init(struct w2c_unkernel *h, uint32_t dev) {return dev ? 0 : 16;}
uint64_t w2c_unkernel_wasm_driver_virtio_features(struct w2c_unkernel *h, uint32_t dev) {return dev ? 0 : (UINT64_C(1) << 32) | (UINT64_C(1) << 3);}
uint32_t w2c_unkernel_wasm_driver_virtio_set_features(struct w2c_unkernel *h, uint32_t dev, uint64_t f) {return dev ? (uint32_t)-19 : f & ~((UINT64_C(1) << 32) | (UINT64_C(1) << 3)) ? (uint32_t)-22 : 0;}
void w2c_unkernel_wasm_driver_virtio_config(struct w2c_unkernel *h, uint32_t dev, uint32_t offset, uint64_t buffer, uint32_t size, uint32_t write) {
    if (dev || write) return; void *out = native_guest_range(buffer, size); if (!out) return;
    memset(out, 0, size); uint8_t config[16] = {0}; w32(config + 8, 1);
    if (offset < 16) memcpy(out, config + offset, size < 16 - offset ? size : 16 - offset);
}
void w2c_unkernel_wasm_driver_virtio_status(struct w2c_unkernel *h, uint32_t dev, uint32_t value) {
    if (dev) return; native_device_lock();
    status = value & 255;
    if (!status) {for (unsigned i = 0; i < MAX_RESOURCES; i++) release(&resources[i]); memset(queues, 0, sizeof(queues)); isr = 0;}
    native_device_unlock();
}
uint32_t w2c_unkernel_wasm_driver_virtio_queue_max(struct w2c_unkernel *h, uint32_t dev, uint32_t q) {return dev || q > 1 ? 0 : q ? 16 : 256;}
uint32_t w2c_unkernel_wasm_driver_virtio_queue_set(struct w2c_unkernel *h, uint32_t dev, uint32_t q, uint32_t count, uint64_t desc, uint64_t avail, uint64_t used) {
    if (dev || q > 1) return (uint32_t)-19;
    if (count && (count > (q ? 16 : 256) || (count & (count - 1)) || desc % 16 || avail % 2 || used % 4 || !native_guest_range(desc, count * 16) || !native_guest_range(avail, 6 + count * 2) || !native_guest_range(used, 6 + count * 8))) return (uint32_t)-22;
    native_device_lock(); queues[q] = (struct queue){count, 0, desc, avail, used}; native_device_unlock(); return 0;
}
uint32_t w2c_unkernel_wasm_driver_virtio_interrupt(struct w2c_unkernel *h, uint32_t dev) {
    if (dev) return 0; native_device_lock(); uint32_t value = isr; isr = 0; native_device_unlock(); return value;
}
void w2c_unkernel_wasm_driver_virtio_notify(struct w2c_unkernel *h, uint32_t dev, uint32_t q) {
    if (dev || q > 1) return; native_device_lock(); notify(q); native_device_unlock();
}
