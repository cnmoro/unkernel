/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * Compile kwemu's hot blocks to native code using Cranelift. The kernel itself
 * remains AOT C; only emitted, bounded CPU blocks enter Wasmtime. */
#include "jit.h"
#include "memory-limit.h"
#include "platform.h"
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
#ifdef KW_NATIVE_SMP
static wasmtime_sharedmemory_t *shared_memory;
#endif
static _Thread_local jit_memory_t *memory;
static _Thread_local wasm_rt_funcref_table_t *table;
static _Thread_local struct slot **slots;
static _Thread_local uint64_t compiled, entered, failed;
static _Thread_local int trace;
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
#ifndef KW_NATIVE_SMP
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
#endif
static uint64_t run(void *opaque, uint64_t x, uint64_t cpu, uint64_t irqp, uint64_t budget) {
    struct slot *s = opaque;
    wasmtime_val_raw_t values[4] = {{.i64 = x}, {.i64 = cpu}, {.i64 = irqp}, {.i64 = budget}};
    wasm_trap_t *trap = NULL;
    if (trace && (entered < 5 || entered % 1000000 == 0)) fprintf(stderr, "jit enter %llu: cpu=%llx budget=%llu\n", (unsigned long long)entered, (unsigned long long)cpu, (unsigned long long)budget);
    wasmtime_error_t *error = wasmtime_func_call_unchecked(s->context, &s->function, values, 4, &trap);
    if (error || trap) {report(error, trap); native_process_exit(254);}
    if (trace && entered < 5) fprintf(stderr, "jit result %llx\n", (unsigned long long)values[0].i64);
    entered++; return values[0].i64;
}
static int create_engine(jit_memory_t *m) {
    wasm_config_t *config = wasm_config_new();
    wasmtime_config_wasm_memory64_set(config, true);
    wasmtime_config_memory_reservation_set(config, 0);
    wasmtime_config_memory_guard_size_set(config, 0);
    wasmtime_config_memory_reservation_for_growth_set(config, 0);
    wasmtime_config_memory_init_cow_set(config, false);
    wasmtime_config_signals_based_traps_set(config, false);
    wasmtime_config_cranelift_opt_level_set(config, WASMTIME_OPT_LEVEL_SPEED);
#ifdef KW_NATIVE_SMP
    wasmtime_config_wasm_threads_set(config, true);
    wasmtime_config_shared_memory_set(config, true);
#else
    wasmtime_memory_creator_t creator = {.env = m, .new_memory = new_memory};
    wasmtime_config_host_memory_creator_set(config, &creator);
#endif
    engine = wasm_engine_new_with_config(config);
    return engine ? 0 : -1;
}
#ifdef KW_NATIVE_SMP
int jit_shared_memory(jit_memory_t *m) {
    // Before kernel instantiation, give both AOT C and every JIT store the
    // same Wasmtime-owned shared allocation. It never grows or moves. WABT's
    // allocator is calloc in this build; its metadata/lock remain initialized.
    if (create_engine(m)) return -1;
    wasm_memorytype_t *type = NULL;
    wasmtime_error_t *error = wasmtime_memorytype_new(m->pages, true, m->pages, true, true, 16, &type);
    if (!error) error = wasmtime_sharedmemory_new(engine, type, &shared_memory);
    if (type) wasm_memorytype_delete(type);
    if (error) {report(error, NULL); return -1;}
    if (wasmtime_sharedmemory_data_size(shared_memory) != m->size) return -1;
    free((void *)m->data);
    m->data = (_Atomic volatile uint8_t *)wasmtime_sharedmemory_data(shared_memory);
    m->data_end = m->data + m->size;
    return 0;
}
#endif
int jit_open(jit_memory_t *m, wasm_rt_funcref_table_t *t) {
    trace = getenv("KW_NATIVE_JIT_TRACE") != NULL;
    memory = m; table = t;
#ifndef KW_NATIVE_SMP
    if (create_engine(m)) return -1;
#endif
    slots = calloc(t->size, sizeof(*slots));
    if (!engine || !slots) {jit_close(); return -1;}
    // CPU 0 initializes the engine/module before any secondary is started.
    if (memory_module) return 0;
    // Wasmtime 48's host Memory::new bypasses the configured memory creator.
    // A tiny module-defined memory goes through it. No data segments are used.
    char wat[256];
#ifdef KW_NATIVE_SMP
    int len = snprintf(wat, sizeof(wat), "(module (table (export \"table\") i64 %llu funcref))", (unsigned long long)t->size);
#else
    int len = snprintf(wat, sizeof(wat), "(module (memory (export \"memory\") i64 %llu %llu) (table (export \"table\") i64 %llu funcref))", (unsigned long long)(m->size / 65536), (unsigned long long)(m->size / 65536), (unsigned long long)t->size);
#endif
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
    wasm_trap_t *trap = NULL;
    if (!s) return -1;
    void *adjusted = NULL;
#ifdef KW_NATIVE_SMP
    // Browser blocks declare a 16 GiB maximum. The native shared allocation
    // can exceed that; preserve its actual fixed size in the import contract.
    if (memory->pages > 262144 && native_memory_limit(bytes, length, memory->pages, &adjusted, &length)) {
        free(s); return -1;
    }
#endif
    wasmtime_error_t *error = wasmtime_module_new(engine, adjusted ? adjusted : bytes, length, &module);
    free(adjusted);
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
#ifdef KW_NATIVE_SMP
    imported[0].kind = WASMTIME_EXTERN_SHAREDMEMORY;
    imported[0].of.sharedmemory = shared_memory;
    if (wasmtime_sharedmemory_data(shared_memory) != (uint8_t *)memory->data || wasmtime_sharedmemory_data_size(shared_memory) != memory->size) {
        error = wasmtime_error_new("JIT memory is not the shared native guest memory"); goto fail;
    }
#else
    if (!wasmtime_instance_export_get(s->context, &memory_instance, "memory", 6, &imported[0]) || imported[0].kind != WASMTIME_EXTERN_MEMORY) {
        error = wasmtime_error_new("missing native JIT memory export"); goto fail;
    }
    if (wasmtime_memory_data(s->context, &imported[0].of.memory) != memory->data || wasmtime_memory_data_size(s->context, &imported[0].of.memory) != memory->size) {
        error = wasmtime_error_new("JIT memory is not the native guest memory"); goto fail;
    }
#endif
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
#ifndef KW_NATIVE_SMP
    if (memory_module) {wasmtime_module_delete(memory_module); memory_module = NULL;}
    if (engine) {wasm_engine_delete(engine); engine = NULL;}
#endif
    // Shared engine/memory outlive all CPU threads and are released at process
    // exit. Never free the shared allocation during another CPU's execution.
    fprintf(stderr, "native jit (exiting CPU): %llu compiled, %llu calls, %llu failures\n", (unsigned long long)compiled, (unsigned long long)entered, (unsigned long long)failed);
}
