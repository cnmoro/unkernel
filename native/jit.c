/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * Compile kwemu's hot blocks to native code using Cranelift. The kernel itself
 * remains AOT C; only emitted, bounded CPU blocks enter Wasmtime. */
#include "jit.h"
#include "kernel.h"
#include <wasmtime.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
struct slot {
    wasmtime_store_t *store;
    wasmtime_context_t *context;
    wasmtime_func_t function;
    wasm_rt_funcref_t original;
};
static wasm_engine_t *engine;
static wasmtime_module_t *memory_module;
static wasm_rt_memory_t *memory;
static wasm_rt_funcref_table_t *table;
static struct slot **slots;
static uint64_t compiled, entered, failed;
static int trace;
static wasm_trap_t *generic(void *env, wasmtime_caller_t *caller, const wasmtime_val_t *args, size_t nargs, wasmtime_val_t *results, size_t nresults) {
    wasm_rt_funcref_t *ref = env;
    uint64_t (*fn)(void *, uint64_t, uint64_t, uint64_t, uint64_t) = (void *)ref->func;
    results[0].kind = WASMTIME_I64;
    results[0].of.i64 = fn(ref->module_instance, args[0].of.i64, args[1].of.i64, args[2].of.i64, args[3].of.i64);
    return NULL;
}
static void report(wasmtime_error_t *error, wasm_trap_t *trap) {
    wasm_name_t text;
    if (error) {wasmtime_error_message(error, &text); wasmtime_error_delete(error);}
    else {wasm_trap_message(trap, &text); wasm_trap_delete(trap);}
    fprintf(stderr, "native jit: %.*s\n", (int)text.size, text.data); wasm_name_delete(&text);
}
static uint8_t *get_memory(void *env, size_t *size, size_t *capacity) {
    wasm_rt_memory_t *m = env; *size = m->size; *capacity = m->size; return m->data;
}
static wasmtime_error_t *grow_memory(void *env, size_t size) {
    return size <= ((wasm_rt_memory_t *)env)->size ? NULL : wasmtime_error_new("native guest memory is fixed");
}
static wasmtime_error_t *new_memory(void *env, const wasm_memorytype_t *type, size_t minimum, size_t maximum, size_t reserved, size_t guard, wasmtime_linear_memory_t *out) {
    wasm_rt_memory_t *m = env;
    if (!wasmtime_memorytype_is64(type) || wasmtime_memorytype_isshared(type) || minimum > m->size || reserved > m->size || guard) return wasmtime_error_new("incompatible native JIT memory request");
    *out = (wasmtime_linear_memory_t){.env = m, .get_memory = get_memory, .grow_memory = grow_memory};
    return NULL;
}
static uint64_t run(void *opaque, uint64_t x, uint64_t cpu, uint64_t irqp, uint64_t budget) {
    struct slot *s = opaque;
    wasmtime_val_raw_t values[4] = {{.i64 = x}, {.i64 = cpu}, {.i64 = irqp}, {.i64 = budget}};
    wasm_trap_t *trap = NULL;
    if (trace && (entered < 5 || entered % 1000000 == 0)) fprintf(stderr, "jit enter %llu: cpu=%llx budget=%llu\n", (unsigned long long)entered, (unsigned long long)cpu, (unsigned long long)budget);
    wasmtime_error_t *error = wasmtime_func_call_unchecked(s->context, &s->function, values, 4, &trap);
    if (error || trap) {report(error, trap); exit(254);}
    if (trace && entered < 5) fprintf(stderr, "jit result %llx\n", (unsigned long long)values[0].i64);
    entered++; return values[0].i64;
}
int jit_open(wasm_rt_memory_t *m, wasm_rt_funcref_table_t *t) {
    trace = getenv("KW_NATIVE_JIT_TRACE") != NULL;
    memory = m; table = t;
    wasm_config_t *config = wasm_config_new();
    wasmtime_config_wasm_memory64_set(config, true);
    wasmtime_config_memory_reservation_set(config, 0);
    wasmtime_config_memory_guard_size_set(config, 0);
    wasmtime_config_memory_reservation_for_growth_set(config, 0);
    wasmtime_config_memory_init_cow_set(config, false);
    wasmtime_config_signals_based_traps_set(config, false);
    wasmtime_config_cranelift_opt_level_set(config, WASMTIME_OPT_LEVEL_SPEED);
    wasmtime_memory_creator_t creator = {.env = m, .new_memory = new_memory};
    wasmtime_config_host_memory_creator_set(config, &creator);
    engine = wasm_engine_new_with_config(config);
    slots = calloc(t->size, sizeof(*slots));
    if (!engine || !slots) {jit_close(); return -1;}
    // Wasmtime 48's host Memory::new bypasses the configured memory creator.
    // A tiny module-defined memory goes through it. No data segments are used.
    char wat[256];
    int len = snprintf(wat, sizeof(wat), "(module (memory (export \"memory\") i64 %llu %llu) (table (export \"table\") i64 %llu funcref))", (unsigned long long)(m->size / 65536), (unsigned long long)(m->size / 65536), (unsigned long long)t->size);
    wasm_byte_vec_t code;
    wasmtime_error_t *error = wasmtime_wat2wasm(wat, len, &code);
    if (error) {report(error, NULL); jit_close(); return -1;}
    error = wasmtime_module_new(engine, (uint8_t *)code.data, code.size, &memory_module);
    wasm_byte_vec_delete(&code);
    if (error) {report(error, NULL); jit_close(); return -1;}
    return 0;
}
int jit_compile(const void *bytes, size_t length, uint32_t index) {
    if (!engine || !index || index >= table->size || !table->data[index].func || !length || length > 1024 * 1024) return -1;
    struct slot *s = calloc(1, sizeof(*s));
    wasmtime_module_t *module = NULL;
    wasm_memorytype_t *type = NULL;
    wasm_trap_t *trap = NULL;
    if (!s) return -1;
    wasmtime_error_t *error = wasmtime_module_new(engine, bytes, length, &module);
    if (error) goto fail;
    // Only the existing kernel memory and optional generic-instruction table
    // can be imported. No WASI or operating-system services enter JIT modules.
    wasm_importtype_vec_t imports; wasmtime_module_imports(module, &imports);
    size_t import_count = imports.size;
    int valid = import_count == 1 || import_count == 2;
    for (size_t i = 0; valid && i < import_count; i++) {
        const wasm_name_t *mod = wasm_importtype_module(imports.data[i]), *name = wasm_importtype_name(imports.data[i]);
        valid = mod->size == 3 && !memcmp(mod->data, "env", 3) && name->size == (i ? 5 : 6) && !memcmp(name->data, i ? "table" : "memory", name->size)
            && wasm_externtype_kind(wasm_importtype_type(imports.data[i])) == (i ? WASM_EXTERN_TABLE : WASM_EXTERN_MEMORY);
    }
    wasm_importtype_vec_delete(&imports);
    if (!valid) {error = wasmtime_error_new("unexpected native JIT imports"); goto fail;}
    s->store = wasmtime_store_new(engine, NULL, NULL);
    s->context = wasmtime_store_context(s->store);
    wasmtime_instance_t memory_instance;
    error = wasmtime_instance_new(s->context, memory_module, NULL, 0, &memory_instance, &trap);
    if (error || trap) goto fail;
    wasmtime_extern_t imported[2];
    if (!wasmtime_instance_export_get(s->context, &memory_instance, "memory", 6, &imported[0]) || imported[0].kind != WASMTIME_EXTERN_MEMORY) {
        error = wasmtime_error_new("missing native JIT memory export"); goto fail;
    }
    if (wasmtime_memory_data(s->context, &imported[0].of.memory) != memory->data || wasmtime_memory_data_size(s->context, &imported[0].of.memory) != memory->size) {
        error = wasmtime_error_new("JIT memory is not the native guest memory"); goto fail;
    }
    if (import_count == 2) {
        if (!wasmtime_instance_export_get(s->context, &memory_instance, "table", 5, &imported[1]) || imported[1].kind != WASMTIME_EXTERN_TABLE) {error = wasmtime_error_new("missing JIT table"); goto fail;}
        wasm_valtype_t *p[4] = {wasm_valtype_new_i64(), wasm_valtype_new_i64(), wasm_valtype_new_i64(), wasm_valtype_new_i64()};
        wasm_valtype_t *r[1] = {wasm_valtype_new_i64()};
        wasm_valtype_vec_t pv, rv; wasm_valtype_vec_new(&pv, 4, p); wasm_valtype_vec_new(&rv, 1, r);
        wasm_functype_t *signature = wasm_functype_new(&pv, &rv);
        wasm_rt_func_type_t native_type = wasm2c_kernel_get_func_type(4, 1, WASM_RT_I64, WASM_RT_I64, WASM_RT_I64, WASM_RT_I64, WASM_RT_I64);
        for (uint32_t i = 1; i < table->size; i++) {
            wasm_rt_funcref_t *ref = &table->data[i];
            if (!ref->func || (!ref->func_type || memcmp(ref->func_type, native_type, 32))) continue;
            wasmtime_val_t value = {.kind = WASMTIME_FUNCREF};
            wasmtime_func_new(s->context, signature, generic, ref, NULL, &value.of.funcref);
            error = wasmtime_table_set(s->context, &imported[1].of.table, i, &value);
            if (error) break;
        }
        wasm_functype_delete(signature);
        if (error) goto fail;
    }
    wasmtime_instance_t instance;
    error = wasmtime_instance_new(s->context, module, imported, import_count, &instance, &trap);
    if (error || trap) goto fail;
    wasmtime_extern_t function;
    if (!wasmtime_instance_export_get(s->context, &instance, "f", 1, &function) || function.kind != WASMTIME_EXTERN_FUNC) {error = wasmtime_error_new("missing native JIT function"); goto fail;}
    s->function = function.of.func;
    wasm_functype_t *ft = wasmtime_func_type(s->context, &s->function);
    const wasm_valtype_vec_t *params = wasm_functype_params(ft), *results = wasm_functype_results(ft);
    valid = params->size == 4 && results->size == 1;
    for (size_t i = 0; valid && i < params->size; i++) valid = wasm_valtype_kind(params->data[i]) == WASM_I64;
    if (valid) valid = wasm_valtype_kind(results->data[0]) == WASM_I64;
    wasm_functype_delete(ft);
    if (!valid) {error = wasmtime_error_new("invalid native JIT signature"); goto fail;}
    wasmtime_module_delete(module);
    jit_free(index);
    s->original = table->data[index]; slots[index] = s;
    table->data[index].func = (wasm_rt_function_ptr_t)run;
    table->data[index].module_instance = s;
    compiled++;
    if (trace) fprintf(stderr, "jit compiled %llu slot %u (%zu bytes)\n", (unsigned long long)compiled, index, length);
    return 0;
fail:
    failed++; if (failed <= 5 && (error || trap)) report(error, trap);
    else {if (error) wasmtime_error_delete(error); if (trap) wasm_trap_delete(trap);}
    if (type) wasm_memorytype_delete(type);
    if (module) wasmtime_module_delete(module);
    if (s->store) wasmtime_store_delete(s->store);
    free(s); return -1;
}
void jit_free(uint32_t index) {
    if (!slots || index >= table->size || !slots[index]) return;
    struct slot *s = slots[index]; table->data[index] = s->original;
    wasmtime_store_delete(s->store); free(s); slots[index] = NULL;
}
void jit_close(void) {
    if (slots) {for (uint32_t i = 0; i < table->size; i++) jit_free(i); free(slots); slots = NULL;}
    if (memory_module) {wasmtime_module_delete(memory_module); memory_module = NULL;}
    if (engine) {wasm_engine_delete(engine); engine = NULL;}
    fprintf(stderr, "native jit: %llu compiled, %llu calls, %llu failures\n", (unsigned long long)compiled, (unsigned long long)entered, (unsigned long long)failed);
}
