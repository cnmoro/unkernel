/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef KW_NATIVE_BRIDGE_H
#define KW_NATIVE_BRIDGE_H
#include <stddef.h>
#include <stdint.h>
int bridge_open(unsigned port, const char *token);
void bridge_close(void);
int bridge_ready(void);
int bridge_init(uint32_t cid, uint32_t max);
int bridge_poll(void);
int bridge_audio(uint32_t event, uint32_t rate, uint32_t channels, uint32_t format, const void *data, uint32_t size);
int bridge_frame(const uint8_t *rgba, uint32_t width, uint32_t height, uint32_t sequence);
int bridge_send(const void *header, const void *data, uint32_t len);
uint32_t bridge_rx_size(void);
uint32_t bridge_input_count(void);
uint32_t bridge_input_read(void *out, uint32_t max);
uint32_t bridge_receive(void *out, uint32_t max);
#endif
