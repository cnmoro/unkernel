/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * Run as PID 1: force real allocations beyond the requested physical boundary. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <unistd.h>
#ifndef TOUCH_GIB
#define TOUCH_GIB 5
#endif
#ifndef BOUNDARY_GIB
#define BOUNDARY_GIB 4
#endif
int main(void) {
    const size_t size = (size_t)TOUCH_GIB * 1024 * 1024 * 1024, page = 4096;
    mount("proc", "/proc", "proc", 0, NULL);
    unsigned char *p = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (p == MAP_FAILED) { perror("mmap"); goto fail; }
    for (size_t i = 0; i < size; i += page) p[i] = (unsigned char)((i / page) * 17 + 3);
    size_t high = 0;
    int fd = open("/proc/self/pagemap", O_RDONLY);
    if (fd < 0) { perror("pagemap"); goto fail; }
    for (size_t i = 0; i < size; i += page) {
        uint64_t entry;
        if (p[i] != (unsigned char)((i / page) * 17 + 3)) goto fail;
        if (pread(fd, &entry, 8, ((uintptr_t)(p + i) / page) * 8) != 8) goto fail;
        if ((entry >> 63) && ((entry & ((1ULL << 55) - 1)) * page >= ((uint64_t)BOUNDARY_GIB << 30))) high++;
    }
    close(fd);
    if (!high) goto fail;
    printf("NATIVE_HIGH_MEMORY_PASS: touched and verified %d GiB, %zu physical pages above %d GiB\n", TOUCH_GIB, high, BOUNDARY_GIB);
    fflush(stdout); munmap(p, size); sync(); reboot(RB_POWER_OFF); return 0;
fail:
    puts("NATIVE_HIGH_MEMORY_FAIL"); fflush(stdout); reboot(RB_HALT_SYSTEM); return 1;
}
