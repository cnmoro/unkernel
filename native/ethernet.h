/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#ifndef KW_ETHERNET_H
#define KW_ETHERNET_H
#include <stdint.h>
#include <stddef.h>
int ethernet_checksums(uint8_t *frame, size_t len);
int ethernet_send(const uint8_t *frame, size_t len, unsigned mtu, int (*send)(const uint8_t *, size_t));
#endif
