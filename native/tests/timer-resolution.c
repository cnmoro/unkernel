/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro */
#include "platform.h"
#include <stdio.h>
static double measure(void) {
    uint64_t start = native_clock(0);
    for (int i = 0; i < 100; i++) native_wait(1);
    return (native_clock(0) - start) / 100000000.0;
}
int main(void) {
    double before = measure(); native_console_open();
    double active = measure(); native_console_close();
    printf("Windows wait(1): default %.3f ms, VM active %.3f ms\n", before, active);
    return active > 10 ? 1 : 0;
}
