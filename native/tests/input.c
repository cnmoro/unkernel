/* SPDX-License-Identifier: MIT
 * Copyright (C) 2026 cnmoro */
#include <sys/ioctl.h>
#include <sys/time.h>
#include <fcntl.h>
#include <unistd.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <poll.h>
struct input_event {struct timeval time; uint16_t type, code; int32_t value;};
int main(void) {
    struct pollfd devices[16]; int count = 0, key = 0, touch = 0, x = 0, y = 0;
    for (int i = 0; i < 16; i++) {
        char name[64], path[64]; snprintf(path, sizeof(path), "/dev/input/event%d", i);
        int fd = open(path, O_RDONLY | O_NONBLOCK); if (fd < 0) continue;
        if (ioctl(fd, _IOC(_IOC_READ, 'E', 0x06, sizeof(name)), name) < 0) {close(fd); continue;}
        devices[count++] = (struct pollfd){.fd = fd, .events = POLLIN};
    }
    if (count < 2) return 1;
    int ready = open("/tmp/native-input-ready", O_CREAT | O_WRONLY, 0600);
    if (ready < 0) return 2; close(ready);
    for (int attempt = 0; attempt < 30 && (key != 2 || touch != 2 || !x || !y); attempt++) {
        if (poll(devices, count, 1000) < 0) return 3;
        for (int i = 0; i < count; i++) {
            struct input_event ev;
            while (read(devices[i].fd, &ev, sizeof(ev)) == sizeof(ev)) {
                if (ev.type == 1 && ev.code == 30 && ev.value == (key == 0 ? 1 : 0)) key++;
                if (ev.type == 1 && ev.code == 330 && ev.value == (touch == 0 ? 1 : 0)) touch++;
                if (ev.type == 3 && ev.code == 0 && ev.value == 12345) x = 1;
                if (ev.type == 3 && ev.code == 1 && ev.value == 23456) y = 1;
            }
        }
    }
    printf("keyboard=%d touch=%d x=%d y=%d\n", key, touch, x, y);
    return key == 2 && touch == 2 && x && y ? 0 : 4;
}
