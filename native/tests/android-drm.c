/* SPDX-License-Identifier: MIT
 * Copyright (C) 2026 cnmoro */
#include <drm/drm.h>
#include <drm/drm_mode.h>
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
    struct drm_mode_create_dumb create = {.width = 16, .height = 16, .bpp = 32};
    if (ioctl(fd, DRM_IOCTL_MODE_CREATE_DUMB, &create)) fail("CREATE_DUMB on render node");
    struct drm_mode_map_dumb map = {.handle = create.handle};
    if (ioctl(fd, DRM_IOCTL_MODE_MAP_DUMB, &map)) fail("MAP_DUMB on render node");
    if (create.size < 1024 || create.size > 1048576) return 1;
    volatile uint8_t *pixels = mmap(NULL, create.size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, map.offset);
    if (pixels == MAP_FAILED) fail("mmap dumb buffer");
    pixels[0] = 0xa5; pixels[create.size - 1] = 0x5a;
    if (pixels[0] != 0xa5 || pixels[create.size - 1] != 0x5a) return 1;
    if (munmap((void *)pixels, create.size)) fail("munmap");
    struct drm_mode_destroy_dumb destroy = {.handle = create.handle};
    if (ioctl(fd, DRM_IOCTL_MODE_DESTROY_DUMB, &destroy)) fail("DESTROY_DUMB on render node");
    close(fd); puts("NATIVE_ANDROID_RENDER_NODE_DUMB_PASS"); fflush(NULL); reboot(RB_POWER_OFF); return 1;
}
