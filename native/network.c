/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * Local user-mode TCP/UDP networking, without a Wisp relay. */
#include "network.h"
#include "ethernet.h"
#include <slirp/libslirp.h>
#include "platform.h"
#ifndef _WIN32
#include <poll.h>
#else
#include "tap-windows.h"
#define poll WSAPoll
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static Slirp *stack;
static int bridged;
static uint8_t guest_mac[6] = {2, 0, 0, 0, 0, 15};
const uint8_t *net_mac(void) {return guest_mac;}
struct packet { struct packet *next; size_t len; uint8_t data[]; };
static struct packet *first, *last;
static size_t queued;
static int pending_irq;
struct timer { struct timer *next; SlirpTimerCb cb; void *arg; int64_t expires; };
static struct timer *timers;
static struct pollfd *fds;
static size_t nfds, capacity;
static int64_t clock_ns(void *opaque) {
    return (int64_t)native_clock(0);
}
static ssize_t receive_packet(const void *buf, size_t len, void *opaque) {
    if (len > 65550 || queued + len > 8 * 1024 * 1024) return len;
    struct packet *p = malloc(sizeof(*p) + len);
    if (!p) return -1;
    p->next = NULL; p->len = len; memcpy(p->data, buf, len);
    if (last) last->next = p; else first = p;
    last = p; queued += len; pending_irq = 1; return len;
}
int net_take_irq(void) {int result = pending_irq; pending_irq = 0; return result;}
static void guest_error(const char *msg, void *opaque) { fprintf(stderr, "native net: %s\n", msg); }
static void *timer_new(SlirpTimerCb cb, void *arg, void *opaque) {
    struct timer *t = calloc(1, sizeof(*t)); if (!t) abort();
    t->cb = cb; t->arg = arg; t->expires = -1; t->next = timers; timers = t; return t;
}
static void timer_free(void *timer, void *opaque) {
    struct timer **p = &timers; while (*p && *p != timer) p = &(*p)->next;
    if (*p) { struct timer *t = *p; *p = t->next; free(t); }
}
static void timer_mod(void *timer, int64_t expires, void *opaque) { ((struct timer *)timer)->expires = expires; }
#ifdef _WIN32
static void fd_notify(slirp_os_socket fd, void *opaque) {}
#else
static void fd_notify(int fd, void *opaque) {}
#endif
static void notify(void *opaque) {}
#ifdef _WIN32
static int add_poll(slirp_os_socket fd, int events, void *opaque) {
#else
static int add_poll(int fd, int events, void *opaque) {
#endif
    if (nfds == capacity) {
        size_t new_capacity = capacity ? capacity * 2 : 64;
        void *p = realloc(fds, new_capacity * sizeof(*fds)); if (!p) abort();
        fds = p; capacity = new_capacity;
    }
    short e = 0;
    if (events & SLIRP_POLL_IN) e |= POLLIN;
    if (events & SLIRP_POLL_OUT) e |= POLLOUT;
#ifdef _WIN32
    /* Winsock rejects POLLPRI with WSAEINVAL. Its out-of-band flag is
       POLLRDBAND; use the socket-sized libslirp API to preserve SOCKET handles. */
    if (events & SLIRP_POLL_PRI) e |= POLLRDBAND;
#else
    if (events & SLIRP_POLL_PRI) e |= POLLPRI;
#endif
    fds[nfds] = (struct pollfd){ .fd = fd, .events = e };
    return nfds++;
}
static int get_events(int index, void *opaque) {
    int e = 0; short r = fds[index].revents;
    if (r & POLLIN) e |= SLIRP_POLL_IN;
    if (r & POLLOUT) e |= SLIRP_POLL_OUT;
#ifdef _WIN32
    if (r & POLLRDBAND) e |= SLIRP_POLL_PRI;
#else
    if (r & POLLPRI) e |= SLIRP_POLL_PRI;
#endif
    if (r & POLLERR) e |= SLIRP_POLL_ERR;
    if (r & POLLHUP) e |= SLIRP_POLL_HUP;
    return e;
}
#ifdef _WIN32
static void tap_receive(const uint8_t *data, size_t len) {receive_packet(data, len, NULL);}
#endif
int net_open(const char *tap) {
#ifdef _WIN32
    WSADATA data; if (WSAStartup(MAKEWORD(2, 2), &data)) return -1;
#endif
    if (tap) {
#ifdef _WIN32
        if (tap_open(tap, guest_mac)) return -1;
        bridged = 1; return 0;
#else
        fprintf(stderr, "native: TAP bridging is available only on Windows\n"); return -1;
#endif
    }
    SlirpConfig cfg = { .version = 4, .in_enabled = true, .disable_host_loopback = true };
#ifdef _WIN32
    cfg.version = 6; /* Socket-sized callbacks were introduced in config v6. */
#endif
    inet_pton(AF_INET, "10.0.2.0", &cfg.vnetwork);
    inet_pton(AF_INET, "255.255.255.0", &cfg.vnetmask);
    inet_pton(AF_INET, "10.0.2.2", &cfg.vhost);
    inet_pton(AF_INET, "10.0.2.3", &cfg.vnameserver);
    inet_pton(AF_INET, "10.0.2.15", &cfg.vdhcp_start);
    static const SlirpCb cb = { .send_packet = receive_packet, .guest_error = guest_error,
        .clock_get_ns = clock_ns, .timer_new = timer_new, .timer_free = timer_free,
        .timer_mod = timer_mod, .notify = notify,
#ifdef _WIN32
        .register_poll_socket = fd_notify, .unregister_poll_socket = fd_notify,
#else
        .register_poll_fd = fd_notify, .unregister_poll_fd = fd_notify,
#endif
    };
    stack = slirp_new(&cfg, &cb, NULL); return stack ? 0 : -1;
}
void net_poll(void) {
#ifdef _WIN32
    if (bridged) {tap_poll(tap_receive); return;}
#endif
    if (!stack) return;
    int64_t now = clock_ns(NULL) / 1000000;
    for (;;) {
        struct timer *t;
        for (t = timers; t; t = t->next) if (t->expires >= 0 && t->expires <= now) break;
        if (!t) break;
        t->expires = -1; t->cb(t->arg);
    }
    uint32_t timeout = 0; nfds = 0;
#ifdef _WIN32
    slirp_pollfds_fill_socket(stack, &timeout, add_poll, NULL);
#else
    slirp_pollfds_fill(stack, &timeout, add_poll, NULL);
#endif
    /* WSAPoll also rejects an empty descriptor array. */
    int result = nfds ? poll(fds, nfds, 0) : 0;
    slirp_pollfds_poll(stack, result < 0, get_events, NULL);
}
int net_send(const uint8_t *data, size_t len) {
    if ((!stack && !bridged) || len < 14 || len > 65550) return -1;
#ifdef _WIN32
    if (bridged) return ethernet_send(data, len, tap_mtu(), tap_send);
#endif
    uint8_t frame[65550]; memcpy(frame, data, len);
    if (ethernet_checksums(frame, len)) return -1;
    slirp_input(stack, frame, len); return 0;
}
size_t net_rx_size(void) { return first ? first->len : 0; }
size_t net_receive(uint8_t *out, size_t max) {
    if (!first || max < first->len) return 0;
    struct packet *p = first; size_t n = p->len;
    memcpy(out, p->data, n); first = p->next; if (!first) last = NULL;
    queued -= n; free(p); return n;
}
int net_forward(unsigned host, unsigned guest) {
    if (!stack) return -1;
    struct in_addr bind, destination;
    inet_pton(AF_INET, "127.0.0.1", &bind); inet_pton(AF_INET, "10.0.2.15", &destination);
    return slirp_add_hostfwd(stack, 0, bind, host, destination, guest);
}
void net_close(void) {
#ifdef _WIN32
    if (bridged) tap_close();
#endif
    bridged = 0;
    if (stack) { slirp_cleanup(stack); stack = NULL; }
    while (first) { struct packet *p = first; first = p->next; free(p); }
    last = NULL; queued = 0; free(fds); fds = NULL; nfds = capacity = 0;
}
