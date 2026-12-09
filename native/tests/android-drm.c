/* SPDX-License-Identifier: MIT
 * Copyright (C) 2026 cnmoro */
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
static void fail(const char *operation) {perror(operation); fflush(NULL); exit(1);}
int main(void) {
    if (mount("devtmpfs", "/dev", "devtmpfs", 0, NULL)) fail("mount devtmpfs");
    int fd = open("/dev/dri/renderD128", O_RDWR);
    if (fd < 0) fail("open render node");
    struct drm_mode_create_dumb create = {.width = 32, .height = 32, .bpp = 32};
    if (ioctl(fd, DRM_IOCTL_MODE_CREATE_DUMB, &create)) fail("CREATE_DUMB on render node");
    struct drm_mode_map_dumb map = {.handle = create.handle};
    if (ioctl(fd, DRM_IOCTL_MODE_MAP_DUMB, &map)) fail("MAP_DUMB on render node");
    if (create.size < 4096 || create.size > 1048576) return 1;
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
    struct drm_mode_fb_cmd2 fb = {.width = 32, .height = 32, .pixel_format = DRM_FORMAT_ABGR8888};
    fb.handles[0] = imported.handle; fb.pitches[0] = create.pitch;
    if (ioctl(card, DRM_IOCTL_MODE_ADDFB2, &fb)) fail("RGBA framebuffer from render-node dma buffer");
    if (ioctl(card, DRM_IOCTL_MODE_RMFB, &fb.fb_id)) fail("remove framebuffer");
    close(card); close(exported.fd);
    if (munmap((void *)pixels, create.size)) fail("munmap");
    struct drm_mode_destroy_dumb destroy = {.handle = create.handle};
    if (ioctl(fd, DRM_IOCTL_MODE_DESTROY_DUMB, &destroy)) fail("DESTROY_DUMB on render node");
    close(fd); puts("NATIVE_ANDROID_RENDER_NODE_DUMB_PASS"); fflush(NULL); reboot(RB_POWER_OFF); return 1;
}
