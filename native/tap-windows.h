/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef KW_TAP_WINDOWS_H
#define KW_TAP_WINDOWS_H
#include <stdint.h>
#include <stddef.h>
int tap_open(const char *guid, uint8_t mac[6]);
void tap_close(void);
unsigned tap_mtu(void);
void tap_poll(void (*receive)(const uint8_t *, size_t));
int tap_send(const uint8_t *data, size_t len);
#endif
