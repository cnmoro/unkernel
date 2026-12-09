# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Validate wire checksums/segmentation independently of the native implementation."""
import ctypes as c
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest


def checksum(data):
    data += b'\0' * (len(data) % 2)
    total = sum(struct.unpack('!' + 'H' * (len(data) // 2), data))
    while total >> 16:
        total = (total & 65535) + (total >> 16)
    return (~total) & 65535


class Ethernet(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.work = tempfile.TemporaryDirectory(prefix='ethernet-test-')
        library = Path(cls.work.name) / 'ethernet.so'
        source = Path(__file__).resolve().parents[1] / 'ethernet.c'
        subprocess.run([os.environ.get('CC', 'cc'), '-shared', '-fPIC', '-Wall', '-Wextra', '-Werror', '-O2', str(source), '-o', str(library)], check=True)
        cls.lib = c.CDLL(str(library))
        cls.callback = c.CFUNCTYPE(c.c_int, c.c_void_p, c.c_size_t)
        cls.lib.ethernet_send.argtypes = [c.c_void_p, c.c_size_t, c.c_uint, cls.callback]

    @classmethod
    def tearDownClass(cls):
        cls.work.cleanup()

    def send(self, packet, mtu=1500):
        frames = []
        @self.callback
        def receive(pointer, size):
            frames.append(c.string_at(pointer, size))
            return 0
        result = self.lib.ethernet_send(packet, len(packet), mtu, receive)
        return result, frames

    def tcp(self, payload, flags=0x99, seq=0xfffffff0):
        ethernet = bytes.fromhex('0200000000010200000000020800')
        ip = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 40 + len(payload), 65534, 0x4000, 64, 6, 0, b'\xc0\xa8\x01\x02', b'\xc0\xa8\x01\x03')
        tcp = struct.pack('!HHIIBBHHH', 1000, 2000, seq, 0, 0x50, flags, 65535, 0, 0)
        return ethernet + ip + tcp + payload

    def validate_tcp(self, frame):
        ip = frame[14:34]
        self.assertEqual(checksum(ip), 0)
        self.assertEqual(struct.unpack('!H', ip[2:4])[0], len(frame) - 14)
        self.assertEqual(checksum(ip[12:20] + struct.pack('!BBH', 0, 6, len(frame) - 34) + frame[34:]), 0)

    def test_tso_reassembly_sequence_wrap_and_flags(self):
        payload = bytes(range(251)) * 240
        result, frames = self.send(self.tcp(payload))
        self.assertEqual(result, 0)
        self.assertGreater(len(frames), 30)
        self.assertEqual(b''.join(f[54:] for f in frames), payload)
        offset = 0
        for index, frame in enumerate(frames):
            self.assertLessEqual(len(frame), 1514)
            self.validate_tcp(frame)
            self.assertEqual(struct.unpack('!I', frame[38:42])[0], (0xfffffff0 + offset) & 0xffffffff)
            self.assertEqual(struct.unpack('!H', frame[18:20])[0], (65534 + index) & 65535)
            self.assertEqual(bool(frame[47] & 0x80), index == 0)
            self.assertEqual(frame[47] & 9, 9 if index == len(frames) - 1 else 0)
            offset += len(frame) - 54

    def test_odd_length_tcp(self):
        result, frames = self.send(self.tcp(b'hello'))
        self.assertEqual(result, 0)
        self.assertEqual(len(frames), 1)
        self.validate_tcp(frames[0])

    def test_ipv6_udp_and_neighbor_discovery(self):
        for protocol, payload in [(17, struct.pack('!HHHH', 100, 200, 13, 0) + b'hello'), (58, b'\x87\0\0\0' + bytes(20))]:
            addresses = bytes.fromhex('fe800000000000000000000000000001ff0200000000000000000001ff000002')
            ip = struct.pack('!IHBB', 6 << 28, len(payload), protocol, 64) + addresses
            result, frames = self.send(bytes.fromhex('3333ff00000202000000000186dd') + ip + payload)
            self.assertEqual(result, 0)
            self.assertEqual(checksum(addresses + struct.pack('!I3xB', len(payload), protocol) + frames[0][54:]), 0)

    def test_arp_unchanged(self):
        packet = bytes.fromhex('ffffffffffff0200000000010806') + bytes(46)
        self.assertEqual(self.send(packet), (0, [packet]))

    def test_malformed_and_truncated_packets(self):
        packet = self.tcp(bytes(3000))
        for length in range(54):
            self.assertEqual(self.send(packet[:length])[0], -1)
        self.assertEqual(self.send(packet, 100)[0], -1)
        bad = bytearray(packet); bad[46] = 0xf0; bad[16:18] = struct.pack('!H', 40)
        self.assertEqual(self.send(bytes(bad))[0], -1)

    def test_send_failure_stops_segmentation(self):
        calls = []
        @self.callback
        def fail(pointer, size):
            calls.append(size)
            return -1
        packet = self.tcp(bytes(8000))
        self.assertEqual(self.lib.ethernet_send(packet, len(packet), 1500, fail), -1)
        self.assertEqual(len(calls), 1)


if __name__ == '__main__':
    unittest.main()
