# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Exercise the actual native framing over loopback, including invalid UI input."""
import ctypes as c
import os
from pathlib import Path
import socket
import struct
import subprocess
import tempfile
import unittest


class Bridge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.work = tempfile.TemporaryDirectory(prefix='native-bridge-')
        root = Path(__file__).resolve().parents[1]
        library = Path(cls.work.name) / 'bridge.so'
        subprocess.run([os.environ.get('CC', 'cc'), '-shared', '-fPIC', '-O1',
                        str(root / 'bridge.c'), '-o', str(library)], check=True)
        cls.lib = c.CDLL(str(library))
        cls.lib.bridge_open.argtypes = [c.c_uint, c.c_char_p]
        cls.lib.bridge_input_read.argtypes = [c.c_void_p, c.c_uint]
        cls.lib.bridge_audio.argtypes = [c.c_uint, c.c_uint, c.c_uint, c.c_uint, c.c_void_p, c.c_uint]
        cls.lib.bridge_frame.argtypes = [c.c_void_p, c.c_uint, c.c_uint, c.c_uint]

    @classmethod
    def tearDownClass(cls):
        cls.work.cleanup()

    def setUp(self):
        self.listener = socket.socket()
        self.listener.bind(('127.0.0.1', 0))
        self.listener.listen(1)
        self.assertEqual(self.lib.bridge_open(self.listener.getsockname()[1], b'a' * 64), 0)
        self.peer, _ = self.listener.accept()
        self.peer.settimeout(2)
        self.lib.bridge_poll()
        self.assertEqual(self.read(64), b'a' * 64)

    def tearDown(self):
        self.lib.bridge_close()
        self.peer.close()
        self.listener.close()

    def read(self, count):
        data = b''
        while len(data) < count:
            part = self.peer.recv(count - len(data))
            self.assertTrue(part)
            data += part
        return data

    def send(self, payload):
        self.peer.sendall(struct.pack('<I', len(payload)) + payload)
        return self.lib.bridge_poll()

    def test_input_order_and_partial_consumption(self):
        events = struct.pack('<HHHHi', 2, 3, 0, 0, 32767) + struct.pack('<HHHHi', 2, 1, 272, 0, 1)
        self.assertGreater(self.send(b'\x04' + events), 0)
        self.assertEqual(self.lib.bridge_input_count(), 2)
        out = c.create_string_buffer(12)
        self.assertEqual(self.lib.bridge_input_read(out, 1), 1)
        self.assertEqual(out.raw, events[:12])
        self.assertEqual(self.lib.bridge_input_read(out, 100), 1)
        self.assertEqual(out.raw, events[12:])
        self.assertEqual(self.lib.bridge_input_count(), 0)

    def test_invalid_device(self):
        self.assertEqual(self.send(b'\x04' + struct.pack('<HHHHi', 3, 1, 30, 0, 1)), -1)

    def test_short_vsock(self):
        self.assertEqual(self.send(b'\x02\x00'), -1)

    def test_partial_input_event(self):
        self.assertEqual(self.send(b'\x04' + b'\x00' * 11), -1)

    def test_queue_capacity_is_bounded(self):
        event = struct.pack('<HHHHi', 0, 0, 0, 0, 0)
        self.assertGreater(self.send(b'\x04' + event * 4096), 0)
        self.assertEqual(self.send(b'\x04' + event), -1)

    def test_pcm_preserves_stereo_samples(self):
        samples = struct.pack('<hhhh', 8000, -8000, -8000, 8000)
        self.assertEqual(self.lib.bridge_audio(5, 48000, 2, 2, c.c_char_p(samples), len(samples)), 0)
        self.lib.bridge_poll()
        size, = struct.unpack('<I', self.read(4))
        payload = self.read(size)
        self.assertEqual(payload[0], 5)
        self.assertEqual(struct.unpack('<IIII', payload[1:17]), (5, 48000, 2, 2))
        self.assertEqual(payload[17:], samples)
        self.assertEqual(self.lib.bridge_audio(5, 48000, 0, 2, None, 0), -22)
        self.assertEqual(self.lib.bridge_audio(5, 48000, 2, 2, c.c_char_p(samples), 3), -22)

    def test_rgba_rows_reassemble(self):
        width, height = 480, 80
        rgba = bytes((i % 251 for i in range(width * height * 4)))
        self.assertEqual(self.lib.bridge_frame(c.c_char_p(rgba), width, height, 42), 0)
        reconstructed, next_row = b'', 0
        while next_row < height:
            self.lib.bridge_poll()
            size, = struct.unpack('<I', self.read(4))
            payload = self.read(size)
            self.assertEqual(payload[0], 3)
            identity, w, h, row, rows = struct.unpack('<IIIII', payload[1:21])
            self.assertEqual((identity, w, h, row), (42, width, height, next_row))
            self.assertEqual(size, 21 + rows * width * 4)
            reconstructed += payload[21:]
            next_row += rows
        self.assertEqual(reconstructed, rgba)


if __name__ == '__main__':
    unittest.main()
