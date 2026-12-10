/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
int main(void) {
    const size_t bytes = 64 * 1024 * 1024, page = 4096;
    unsigned char *p = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (p == MAP_FAILED) {perror("mmap"); return 1;}
    for (size_t i = 0; i < bytes; i += page) memset(p + i, 1 + (i / page) % 251, page);
    if (madvise(p, bytes, MADV_PAGEOUT)) {perror("MADV_PAGEOUT"); return 1;}
    unsigned long long original = 0, compressed = 0;
    for (int n = 0; n < 100; n++) {
        FILE *f = fopen("/sys/block/zram0/mm_stat", "r");
        if (!f) {perror("mm_stat"); return 1;}
        int fields = fscanf(f, "%llu %llu", &original, &compressed); fclose(f);
        if (fields != 2) return 1;
        // Identical-byte pages can use zram's same-filled optimization, with
        // no compressed payload allocation at all; original must still rise.
        if (original >= bytes / 2 && compressed < original) break;
        usleep(100000);
    }
    if (original < bytes / 2 || compressed >= original) {fprintf(stderr, "No compressed swap activity: %llu/%llu\n", original, compressed); return 1;}
    for (size_t i = 0; i < bytes; i += page) {
        unsigned char expected = 1 + (i / page) % 251;
        if (p[i] != expected || p[i + page - 1] != expected) {fprintf(stderr, "Swap data mismatch at %zu\n", i); return 1;}
    }
    munmap(p, bytes);
    printf("NATIVE_ZRAM_PAGES_PASS: %llu original bytes, %llu compressed bytes, data verified\n", original, compressed);
    return 0;
}
