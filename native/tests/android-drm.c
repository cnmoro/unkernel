/* SPDX-License-Identifier: MIT
 * Copyright (C) 2026 cnmoro */
#define _GNU_SOURCE
#include <drm/drm.h>
#include <drm/drm_mode.h>
#include <drm/drm_fourcc.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <unistd.h>
#include <stdlib.h>
#include <string.h>
#include <sched.h>
static void fail(const char *operation) {perror(operation); fflush(NULL); exit(1);}
int main(void) {
    if (mount("devtmpfs", "/dev", "devtmpfs", 0, NULL)) fail("mount devtmpfs");
    int fd = open("/dev/dri/renderD128", O_RDWR);
    if (fd < 0) fail("open render node");
    struct drm_mode_create_dumb create = {.width = 480, .height = 800, .bpp = 32};
    if (ioctl(fd, DRM_IOCTL_MODE_CREATE_DUMB, &create)) fail("CREATE_DUMB on render node");
    struct drm_mode_map_dumb map = {.handle = create.handle};
    if (ioctl(fd, DRM_IOCTL_MODE_MAP_DUMB, &map)) fail("MAP_DUMB on render node");
    if (create.size < 480 * 800 * 4 || create.size > 16 * 1048576) return 1;
    volatile uint8_t *pixels = mmap(NULL, create.size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, map.offset);
    if (pixels == MAP_FAILED) fail("mmap dumb buffer");
    pixels[0] = 0xa5; pixels[create.size - 1] = 0x5a;
    if (pixels[0] != 0xa5 || pixels[create.size - 1] != 0x5a) return 1;
    // Android gralloc allocates on the render node and the composer imports
    // its DMA buffer on the primary node as an RGBA framebuffer.
    struct drm_prime_handle exported = {.handle = create.handle, .flags = DRM_CLOEXEC | DRM_RDWR};
    if (ioctl(fd, DRM_IOCTL_PRIME_HANDLE_TO_FD, &exported)) fail("export dma buffer");
    int card = open("/dev/dri/card0", O_RDWR);
    if (card < 0) fail("open primary node");
    struct drm_prime_handle imported = {.fd = exported.fd};
    if (ioctl(card, DRM_IOCTL_PRIME_FD_TO_HANDLE, &imported)) fail("import dma buffer");
    struct drm_mode_fb_cmd2 fb = {.width = 480, .height = 800, .pixel_format = DRM_FORMAT_ABGR8888};
    fb.handles[0] = imported.handle; fb.pitches[0] = create.pitch;
    if (ioctl(card, DRM_IOCTL_MODE_ADDFB2, &fb)) fail("RGBA framebuffer from render-node dma buffer");
#ifdef NATIVE_SCANOUT_TEST
    for (unsigned y = 0; y < 800; y++) for (unsigned x = 0; x < 480; x++) {
        unsigned p = y * create.pitch + x * 4;
        pixels[p] = x < 240 ? 255 : 0; pixels[p + 1] = x >= 240 ? 255 : 0;
        pixels[p + 2] = y >= 400 ? 255 : 0; pixels[p + 3] = 255;
    }
    uint32_t crtcs[16], connectors[16], encoders[16];
    struct drm_mode_card_res res = {.crtc_id_ptr = (uintptr_t)crtcs, .connector_id_ptr = (uintptr_t)connectors, .count_crtcs = 16, .count_connectors = 16};
    if (ioctl(card, DRM_IOCTL_MODE_GETRESOURCES, &res) || !res.count_crtcs || !res.count_connectors) fail("display resources");
    struct drm_mode_modeinfo modes[128];
    struct drm_mode_get_connector connector = {.connector_id = connectors[0]};
    for (unsigned attempt = 0; attempt < 20; attempt++) {
        connector.count_modes = 0;
        connector.count_encoders = 0; connector.count_props = 0;
        if (ioctl(card, DRM_IOCTL_MODE_GETCONNECTOR, &connector)) fail("probe display mode");
        if (connector.count_modes) break;
        usleep(100000);
    }
    if (!connector.count_modes || connector.count_modes > 128 || connector.count_encoders > 16) {fprintf(stderr,"modes=%u encoders=%u\n",connector.count_modes,connector.count_encoders); fail("display modes unavailable");}
    connector.modes_ptr = (uintptr_t)modes; connector.encoders_ptr = (uintptr_t)encoders;
    connector.count_props = 0;
    if (ioctl(card, DRM_IOCTL_MODE_GETCONNECTOR, &connector)) fail("display mode");
    unsigned selected = 0;
    while (selected < connector.count_modes && (modes[selected].hdisplay != 480 || modes[selected].vdisplay != 800)) selected++;
    if (selected == connector.count_modes) fail("480x800 display mode unavailable");
    struct drm_mode_crtc crtc = {.set_connectors_ptr = (uintptr_t)connectors, .count_connectors = 1, .crtc_id = crtcs[0], .fb_id = fb.fb_id, .mode_valid = 1, .mode = modes[selected]};
    if (ioctl(card, DRM_IOCTL_MODE_SETCRTC, &crtc)) fail("set scanout");
    sleep(2);
#endif
    if (ioctl(card, DRM_IOCTL_MODE_RMFB, &fb.fb_id)) fail("remove framebuffer");
    close(card); close(exported.fd);
    if (munmap((void *)pixels, create.size)) fail("munmap");
    struct drm_mode_destroy_dumb destroy = {.handle = create.handle};
    if (ioctl(fd, DRM_IOCTL_MODE_DESTROY_DUMB, &destroy)) fail("DESTROY_DUMB on render node");
    close(fd);
#ifdef NATIVE_SCANOUT_TEST
    cpu_set_t cpus; CPU_ZERO(&cpus); CPU_SET(1, &cpus);
    if (sched_setaffinity(0, sizeof(cpus), &cpus)) fail("poweroff from CPU 1");
#endif
    puts("NATIVE_ANDROID_RENDER_NODE_DUMB_PASS"); fflush(NULL); reboot(RB_POWER_OFF); return 1;
}
