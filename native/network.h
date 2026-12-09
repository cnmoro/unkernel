/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef KW_NATIVE_NETWORK_H
#define KW_NATIVE_NETWORK_H
#include <stddef.h>
#include <stdint.h>
int net_open(const char *tap);
const uint8_t *net_mac(void);
void net_close(void);
void net_poll(void);
int net_send(const uint8_t *data, size_t len);
size_t net_rx_size(void);
int net_take_irq(void);
size_t net_receive(uint8_t *out, size_t max);
int net_forward(unsigned host, unsigned guest);
#endif
