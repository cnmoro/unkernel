/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef KW_NATIVE_JIT_H
#define KW_NATIVE_JIT_H
#include "wasm-rt.h"
#ifdef KW_NATIVE_SMP
typedef wasm_rt_shared_memory_t jit_memory_t;
int jit_shared_memory(jit_memory_t *memory);
#else
typedef wasm_rt_memory_t jit_memory_t;
#endif
int jit_open(jit_memory_t *memory, wasm_rt_funcref_table_t *table);
int jit_compile(const void *bytes, size_t length, uint32_t slot);
void jit_free(uint32_t slot);
void jit_close(void);
#endif
