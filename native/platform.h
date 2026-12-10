/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef KW_NATIVE_PLATFORM_H
#define KW_NATIVE_PLATFORM_H
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
struct native_context { void *impl; };
_Noreturn void native_process_exit(int code);
uint64_t native_clock(int realtime);
int native_random(void *out, size_t len);
void native_console_open(void);
void native_console_close(void);
int native_input_ready(void);
int64_t native_console_read(void *buf, size_t len);
int64_t native_console_write(int fd, const void *buf, size_t len);
void native_wait(int ms);
uint32_t native_console_size(void);
int native_disk_open(const char *path, int ro, uint64_t *size);
int64_t native_disk_read(int fd, void *buf, size_t len, uint64_t offset);
int64_t native_disk_write(int fd, const void *buf, size_t len, uint64_t offset);
int native_disk_flush(int fd);
int native_disk_discard(int fd, uint64_t offset, uint64_t length);
int native_disk_resize(int fd, uint64_t size);
int native_sparse_file(const char *path);
void native_disk_close(int fd);
int native_file_size(FILE *file, uint64_t *size);
FILE *native_initrd_open(const char *path);
void native_context_initial(struct native_context *ctx);
void native_context_create(struct native_context *ctx, void (*entry)(void));
void native_context_switch(struct native_context *from, struct native_context *to);
void native_context_jump(struct native_context *to);
void native_context_free(struct native_context *ctx);
#endif
