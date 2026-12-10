/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef NATIVE_MEMORY_LIMIT_H
#define NATIVE_MEMORY_LIMIT_H
#include <stddef.h>
#include <stdint.h>
/* Rewrite only the maximum of the first env.memory Memory64 import.
 * The caller owns *output. Other imports and all code remain byte-identical. */
int native_memory_limit(const void *input, size_t size, uint64_t pages,
                        void **output, size_t *output_size);
#endif
