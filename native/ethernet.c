/* SPDX-License-Identifier: GPL-2.0-or-later
 * Copyright (C) 2026 cnmoro
 * kwnet supplies checksum-offloaded frames and IPv4 TCP super-packets.
 * A physical Ethernet bridge needs complete checksums and MTU-sized frames. */
#include "ethernet.h"
#include <string.h>
static unsigned get16(const uint8_t *p) {return ((unsigned)p[0] << 8) | p[1];}
static void put16(uint8_t *p, unsigned n) {p[0] = n >> 8; p[1] = n;}
static unsigned sum16(const uint8_t *p, size_t n, unsigned sum) {
    while (n > 1) {sum += get16(p); p += 2; n -= 2;}
    if (n) sum += (unsigned)*p << 8;
    return sum;
}
static unsigned fold(unsigned sum) {while (sum >> 16) sum = (sum & 65535) + (sum >> 16); return (~sum) & 65535;}
int ethernet_checksums(uint8_t *frame, size_t len) {
    if (len < 14) return -1;
    unsigned type = get16(frame + 12), protocol, n, offset, sum;
    uint8_t *ip = frame + 14, *l4;
    if (type == 0x0800) {
        if (len < 34 || ip[0] >> 4 != 4) return -1;
        unsigned ihl = (ip[0] & 15) * 4, total = get16(ip + 2);
        if (ihl < 20 || total < ihl || total > len - 14) return -1;
        ip[10] = ip[11] = 0; put16(ip + 10, fold(sum16(ip, ihl, 0)));
        if (get16(ip + 6) & 0x3fff) return 0; /* Fragmented packets already have transport checksums. */
        protocol = ip[9]; n = total - ihl; l4 = ip + ihl;
        sum = sum16(ip + 12, 8, protocol + n);
    } else if (type == 0x86dd) {
        if (len < 54 || ip[0] >> 4 != 6 || get16(ip + 4) > len - 54) return -1;
        n = get16(ip + 4); protocol = ip[6]; l4 = ip + 40;
        /* Walk hop-by-hop, routing and destination extension headers. */
        while (protocol == 0 || protocol == 43 || protocol == 60) {
            if (n < 8) return -1;
            unsigned size = ((unsigned)l4[1] + 1) * 8;
            if (size > n) return -1;
            protocol = l4[0]; l4 += size; n -= size;
        }
        if (protocol == 44 || protocol == 50 || protocol == 51) return 0;
        sum = sum16(ip + 8, 32, protocol + n);
    } else return 0;
    if (protocol == 6) {if (n < 20 || (unsigned)(l4[12] >> 4) * 4 < 20 || (unsigned)(l4[12] >> 4) * 4 > n) return -1; offset = 16;}
    else if (protocol == 17) {if (n < 8 || get16(l4 + 4) != n) return -1; offset = 6;}
    else if (type == 0x86dd && protocol == 58) {if (n < 4) return -1; offset = 2;}
    else return 0;
    l4[offset] = l4[offset + 1] = 0;
    unsigned cs = fold(sum16(l4, n, sum));
    if (!cs && protocol == 17) cs = 65535;
    put16(l4 + offset, cs); return 0;
}
int ethernet_send(const uint8_t *data, size_t len, unsigned mtu, int (*send)(const uint8_t *, size_t)) {
    if (len < 14 || len > 65550 || mtu < 576 || mtu > 65535) return -1;
    uint8_t frame[65550]; memcpy(frame, data, len);
    if (len <= mtu + 14) {if (ethernet_checksums(frame, len)) return -1; return send(frame, len);}
    /* NETIF_F_TSO (IPv4 only) is the sole segmentation offload kwnet advertises. */
    uint8_t *ip = frame + 14;
    if (get16(frame + 12) != 0x0800 || len < 54 || ip[0] >> 4 != 4 || ip[9] != 6 || (get16(ip + 6) & 0x3fff)) return -1;
    unsigned ihl = (ip[0] & 15) * 4, total = get16(ip + 2);
    if (ihl < 20 || ihl + 20 > total || total > len - 14) return -1;
    uint8_t *tcp = ip + ihl;
    unsigned thl = (tcp[12] >> 4) * 4, header = ihl + thl;
    if (thl < 20 || header >= mtu || header > total || (tcp[13] & 0x26)) return -1; /* No SYN/RST/URG super-packets. */
    unsigned payload = total - header, maximum = mtu - header, id = get16(ip + 4);
    uint32_t sequence = ((uint32_t)get16(tcp + 4) << 16) | get16(tcp + 6);
    uint8_t flags = tcp[13];
    for (unsigned pos = 0; pos < payload; ) {
        unsigned size = payload - pos; if (size > maximum) size = maximum;
        memcpy(frame + 14 + header, data + 14 + header + pos, size);
        put16(ip + 2, header + size); put16(ip + 4, id++);
        uint32_t seq = sequence + pos; put16(tcp + 4, seq >> 16); put16(tcp + 6, seq);
        tcp[13] = flags;
        if (pos) tcp[13] &= ~0x80; /* CWR only on the first segment. */
        if (pos + size < payload) tcp[13] &= ~0x09; /* FIN/PSH only on the final segment. */
        if (ethernet_checksums(frame, 14 + header + size) || send(frame, 14 + header + size)) return -1;
        pos += size;
    }
    return 0;
}
