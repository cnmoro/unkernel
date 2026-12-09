/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#include "memory-limit.h"
#include <stdlib.h>
#include <string.h>

static int leb(const uint8_t **p, const uint8_t *end, uint64_t *value) {
    *value = 0;
    for (unsigned shift = 0; shift < 70; shift += 7) {
        if (*p == end) return -1;
        uint8_t b = *(*p)++;
        if (shift == 63 && (b & 0xfe)) return -1;
        *value |= (uint64_t)(b & 127) << shift;
        if (!(b & 128)) return 0;
    }
    return -1;
}
static size_t encode(uint8_t *p, uint64_t value) {
    size_t n = 0;
    do { p[n++] = (value & 127) | (value > 127 ? 128 : 0); value >>= 7; } while (value);
    return n;
}
int native_memory_limit(const void *input, size_t size, uint64_t pages,
                        void **output, size_t *output_size) {
    *output = NULL; *output_size = 0;
    if (size < 8 || size > UINT32_MAX || pages > (UINT64_C(1) << 48) ||
        memcmp(input, "\0asm\1\0\0\0", 8)) return -1;
    const uint8_t *start = input, *end = start + size, *p = start + 8;
    while (p != end) {
        unsigned section = *p++;
        const uint8_t *length_start = p;
        uint64_t length;
        if (leb(&p, end, &length) || length > (uint64_t)(end - p)) return -1;
        const uint8_t *payload = p, *section_end = p + length;
        if (section != 2) { p = section_end; continue; }
        uint64_t count, flags, minimum, maximum;
        static const uint8_t name[] = {3,'e','n','v',6,'m','e','m','o','r','y',2};
        if (leb(&p, section_end, &count) || !count ||
            (size_t)(section_end - p) < sizeof(name) || memcmp(p, name, sizeof(name))) return -1;
        p += sizeof(name);
        if (leb(&p, section_end, &flags) || (flags != 5 && flags != 7) ||
            leb(&p, section_end, &minimum) || minimum > pages) return -1;
        const uint8_t *max_start = p;
        if (leb(&p, section_end, &maximum) || minimum > maximum || maximum > (UINT64_C(1) << 48)) return -1;
        uint8_t max_bytes[10], length_bytes[10];
        size_t max_size = encode(max_bytes, pages);
        uint64_t new_length = length - (p - max_start) + max_size;
        if (new_length > UINT32_MAX) return -1;
        size_t length_size = encode(length_bytes, new_length);
        size_t prefix = length_start - start, middle = max_start - payload, tail = end - p;
        if (size > SIZE_MAX - 20) return -1;
        size_t result_size = prefix + length_size + middle + max_size + tail;
        uint8_t *result = malloc(result_size), *out = result;
        if (!result) return -1;
        memcpy(out, start, prefix); out += prefix;
        memcpy(out, length_bytes, length_size); out += length_size;
        memcpy(out, payload, middle); out += middle;
        memcpy(out, max_bytes, max_size); out += max_size;
        memcpy(out, p, tail);
        *output = result; *output_size = result_size; return 0;
    }
    return -1;
}

#ifdef NATIVE_MEMORY_LIMIT_TOOL
#include <stdio.h>
int main(int argc, char **argv) {
    if (argc != 3) { fprintf(stderr, "usage: memory-limit INPUT OUTPUT\n"); return 2; }
    FILE *file = fopen(argv[1], "rb");
    if (!file) { perror(argv[1]); return 1; }
    if (fseek(file, 0, SEEK_END)) return 1;
    long size = ftell(file);
    if (size < 8 || size > 512 * 1024 * 1024 || fseek(file, 0, SEEK_SET)) return 1;
    void *input = malloc((size_t)size), *output = NULL; size_t output_size;
    if (!input || fread(input, 1, (size_t)size, file) != (size_t)size) return 1;
    fclose(file);
    /* Native-only 256 GiB ceiling; the original browser kernel is untouched. */
    int status = native_memory_limit(input, (size_t)size, UINT64_C(256) * 16384, &output, &output_size);
    free(input);
    if (status) { fprintf(stderr, "expected first env.memory Memory64 import with a maximum\n"); return 1; }
    file = fopen(argv[2], "wb");
    if (!file) { perror(argv[2]); free(output); return 1; }
    status = fwrite(output, 1, output_size, file) != output_size;
    if (fclose(file)) status = 1;
    free(output); return status;
}
#endif
