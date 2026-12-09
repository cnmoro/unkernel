/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * Authenticated, loopback-only packet transport for optional desktop services.
 * Kernel execution and network NAT remain native; the UI can reuse SDK vsock. */
#include "bridge.h"
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
typedef SOCKET socket_t;
#define close_socket closesocket
#define would_block() (WSAGetLastError() == WSAEWOULDBLOCK)
#else
#include <sys/socket.h>
#include <arpa/inet.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
typedef int socket_t;
#define INVALID_SOCKET (-1)
#define close_socket close
#define would_block() (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)
#endif
#define LIMIT (8 * 1024 * 1024)
#define FRAME_MAX (65536 + 45)
static socket_t fd = INVALID_SOCKET;
struct message { struct message *next; uint32_t size, offset; uint8_t data[]; };
static struct message *tx_first, *tx_last, *rx_first, *rx_last;
static size_t tx_bytes, rx_bytes;
static uint8_t input[FRAME_MAX + 4];
static size_t have;
static void append(struct message **first, struct message **last, struct message *m) {
    m->next = NULL; m->offset = 0; if (*last) (*last)->next = m; else *first = m; *last = m;
}
static int queue(const void *bytes, uint32_t len, int framed) {
    size_t size = len + (framed ? 4 : 0);
    if (tx_bytes + size > LIMIT) return -11;
    struct message *m = malloc(sizeof(*m) + size); if (!m) return -12;
    m->size = size;
    if (framed) memcpy(m->data, &len, 4);
    memcpy(m->data + (framed ? 4 : 0), bytes, len);
    append(&tx_first, &tx_last, m); tx_bytes += size; return 0;
}
int bridge_open(unsigned port, const char *token) {
    if (!port || port > 65535 || !token || strlen(token) != 64) return -1;
    for (int i = 0; i < 64; i++) if (!((token[i] >= '0' && token[i] <= '9') || (token[i] >= 'a' && token[i] <= 'f'))) return -1;
#ifdef _WIN32
    WSADATA data; if (WSAStartup(MAKEWORD(2, 2), &data)) return -1;
#endif
    fd = socket(AF_INET, SOCK_STREAM, 0); if (fd == INVALID_SOCKET) return -1;
    struct sockaddr_in addr = {0}; addr.sin_family = AF_INET; addr.sin_port = htons(port); addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr))) { bridge_close(); return -1; }
#ifdef _WIN32
    u_long mode = 1; if (ioctlsocket(fd, FIONBIO, &mode)) { bridge_close(); return -1; }
#else
    if (fcntl(fd, F_SETFL, O_NONBLOCK)) { bridge_close(); return -1; }
#endif
    return queue(token, 64, 0);
}
int bridge_ready(void) { return fd != INVALID_SOCKET; }
int bridge_init(uint32_t cid, uint32_t max) {
    if (!bridge_ready()) return -19;
    uint8_t data[9] = {1}; memcpy(data + 1, &cid, 4); memcpy(data + 5, &max, 4); return queue(data, 9, 1);
}
int bridge_send(const void *header, const void *data, uint32_t len) {
    if (!bridge_ready()) return -19;
    if (len > 65536) return -22;
    uint8_t packet[FRAME_MAX]; packet[0] = 2;
    memcpy(packet + 1, header, 44); memcpy(packet + 45, data, len);
    return queue(packet, len + 45, 1);
}
int bridge_poll(void) {
    if (!bridge_ready()) return 0;
    int changed = 0;
    while (tx_first) {
        struct message *m = tx_first;
        int n = send(fd, (const char *)m->data + m->offset, m->size - m->offset, 0);
        if (n < 0 && would_block()) break;
        if (n <= 0) return -1;
        m->offset += n; tx_bytes -= n; changed = 1;
        if (m->offset == m->size) { tx_first = m->next; if (!tx_first) tx_last = NULL; free(m); }
    }
    while (rx_bytes < LIMIT) {
        size_t need = 4;
        if (have >= 4) { uint32_t len; memcpy(&len, input, 4); if (len < 45 || len > FRAME_MAX) return -1; need += len; }
        int n = recv(fd, (char *)input + have, need - have, 0);
        if (n < 0 && would_block()) break;
        if (n <= 0) return -1;
        have += n;
        if (have == need && have > 4) {
            if (input[4] != 2) return -1;
            uint32_t size = have - 5, payload; memcpy(&payload, input + 5 + 24, 4);
            if (payload != size - 44) return -1;
            struct message *m = malloc(sizeof(*m) + size); if (!m) return -1;
            m->size = size; memcpy(m->data, input + 5, size);
            append(&rx_first, &rx_last, m); rx_bytes += size; have = 0; changed = 1;
        }
    }
    return changed;
}
uint32_t bridge_rx_size(void) { return rx_first ? rx_first->size : 0; }
uint32_t bridge_receive(void *out, uint32_t max) {
    if (!rx_first) return 0;
    struct message *m = rx_first; uint32_t size = m->size;
    if (out && max < size) return 0;
    if (out) memcpy(out, m->data, size);
    rx_first = m->next; if (!rx_first) rx_last = NULL;
    rx_bytes -= size; free(m); return size;
}
void bridge_close(void) {
    if (fd != INVALID_SOCKET) { close_socket(fd); fd = INVALID_SOCKET; }
    while (tx_first) { struct message *p = tx_first; tx_first = p->next; free(p); }
    while (rx_first) { struct message *p = rx_first; rx_first = p->next; free(p); }
    tx_last = rx_last = NULL; tx_bytes = rx_bytes = have = 0;
}
