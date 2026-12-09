/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * TAP-Windows6 Ethernet backend. All calls run under the device lock.
 * The user creates the Windows Ethernet bridge; this code never alters it. */
#include "tap-windows.h"
#include <windows.h>
#include <winioctl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>

static HANDLE device = INVALID_HANDLE_VALUE;
static OVERLAPPED rx, tx;
static int reading, writing, failed;
static uint8_t input[65550];
static ULONG mtu = 1500;
unsigned tap_mtu(void) {return mtu;}
struct outgoing {struct outgoing *next; DWORD size; uint8_t data[];};
static struct outgoing *head, *tail;
static size_t queued;

static int failure(const char *operation) {
    if (!failed) fprintf(stderr, "native TAP: %s failed (Windows error %lu). Check the TAP adapter and Ethernet bridge.\n", operation, GetLastError());
    failed = 1; return -1;
}
static int control(DWORD code, void *buffer, DWORD size) {
    OVERLAPPED op = {0}; DWORD count;
    op.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!op.hEvent) return failure("CreateEvent");
    BOOL ok = DeviceIoControl(device, code, buffer, size, buffer, size, &count, &op);
    if (!ok && GetLastError() == ERROR_IO_PENDING) ok = GetOverlappedResult(device, &op, &count, TRUE);
    if (!ok) failure("DeviceIoControl");
    CloseHandle(op.hEvent); return ok ? 0 : -1;
}
void tap_close(void) {
    if (device != INVALID_HANDLE_VALUE) {
        CancelIoEx(device, NULL);
        DWORD count;
        if (reading) GetOverlappedResult(device, &rx, &count, TRUE);
        if (writing) GetOverlappedResult(device, &tx, &count, TRUE);
        CloseHandle(device); device = INVALID_HANDLE_VALUE;
    }
    if (rx.hEvent) CloseHandle(rx.hEvent);
    if (tx.hEvent) CloseHandle(tx.hEvent);
    memset(&rx, 0, sizeof(rx)); memset(&tx, 0, sizeof(tx));
    reading = writing = 0;
    while (head) {struct outgoing *p = head; head = p->next; free(p);}
    tail = NULL; queued = 0;
}
int tap_open(const char *guid, uint8_t mac[6]) {
    /* Never accept arbitrary device paths from a command-line/IPC argument. */
    if (strlen(guid) != 38 || guid[0] != '{' || guid[37] != '}') return -1;
    for (int i = 1; i < 37; i++) {
        if (i == 9 || i == 14 || i == 19 || i == 24) {if (guid[i] != '-') return -1;}
        else if (!isxdigit((unsigned char)guid[i])) return -1;
    }
    char name[64]; snprintf(name, sizeof(name), "\\\\.\\Global\\%s.tap", guid);
    failed = 0;
    device = CreateFileA(name, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_SYSTEM | FILE_FLAG_OVERLAPPED, NULL);
    if (device == INVALID_HANDLE_VALUE) return failure("Open adapter (install TAP-Windows6 and select an unused adapter)");
    rx.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL); tx.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!rx.hEvent || !tx.hEvent) {failure("CreateEvent"); tap_close(); return -1;}
    if (control(CTL_CODE(FILE_DEVICE_UNKNOWN, 1, METHOD_BUFFERED, FILE_ANY_ACCESS), mac, 6)) {tap_close(); return -1;}
    /* Guest identity is stable per adapter and differs from the Windows side. */
    mac[0] = (mac[0] | 2) & 0xfe; mac[5] ^= 0x80;
    if (control(CTL_CODE(FILE_DEVICE_UNKNOWN, 3, METHOD_BUFFERED, FILE_ANY_ACCESS), &mtu, sizeof(mtu)) || mtu < 576 || mtu > 65535) {tap_close(); return -1;}
    ULONG online = 1;
    if (control(CTL_CODE(FILE_DEVICE_UNKNOWN, 6, METHOD_BUFFERED, FILE_ANY_ACCESS), &online, sizeof(online))) {tap_close(); return -1;}
    fprintf(stderr, "native: TAP Ethernet %s, guest MAC %02x:%02x:%02x:%02x:%02x:%02x; DHCP comes from your LAN\n", guid, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    return 0;
}
static void flush(void) {
    for (int batch = 0; batch < 64 && head && !failed; batch++) {
        DWORD count = 0;
        if (writing) {
            if (!GetOverlappedResult(device, &tx, &count, FALSE)) {
                if (GetLastError() == ERROR_IO_INCOMPLETE) return;
                failure("Write completion"); return;
            }
            writing = 0;
        } else {
            ResetEvent(tx.hEvent);
            if (!WriteFile(device, head->data, head->size, &count, &tx)) {
                if (GetLastError() == ERROR_IO_PENDING) {writing = 1; return;}
                failure("Write frame"); return;
            }
        }
        if (count != head->size) {SetLastError(ERROR_WRITE_FAULT); failure("Short Ethernet write"); return;}
        struct outgoing *p = head; head = p->next;
        queued -= p->size; free(p); if (!head) tail = NULL;
    }
}
int tap_send(const uint8_t *data, size_t len) {
    if (device == INVALID_HANDLE_VALUE || failed || len < 14 || len > 65550 || queued + len > 8 * 1024 * 1024) return -1;
    struct outgoing *p = malloc(sizeof(*p) + len); if (!p) return -1;
    p->next = NULL; p->size = (DWORD)len; memcpy(p->data, data, len);
    if (tail) tail->next = p; else head = p;
    tail = p; queued += len; flush(); return failed ? -1 : 0;
}
void tap_poll(void (*receive)(const uint8_t *, size_t)) {
    if (device == INVALID_HANDLE_VALUE || failed) return;
    flush();
    for (int batch = 0; batch < 64 && !failed; batch++) {
        DWORD count = 0;
        if (reading) {
            if (!GetOverlappedResult(device, &rx, &count, FALSE)) {
                if (GetLastError() == ERROR_IO_INCOMPLETE) return;
                failure("Read completion"); return;
            }
            reading = 0;
        } else {
            ResetEvent(rx.hEvent);
            if (!ReadFile(device, input, sizeof(input), &count, &rx)) {
                if (GetLastError() == ERROR_IO_PENDING) {reading = 1; return;}
                failure("Read frame"); return;
            }
        }
        if (count >= 14) receive(input, count);
    }
}
