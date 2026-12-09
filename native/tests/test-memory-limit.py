# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
"""Exercise native-only import rewriting, including malformed/truncated inputs."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def leb(value):
    result = bytearray()
    while value > 127:
        result.append((value & 127) | 128)
        value >>= 7
    result.append(value)
    return bytes(result)


def module(maximum=262144, flags=7, minimum=0, extra=b''):
    payload = b'\1\3env\6memory\2' + leb(flags) + leb(minimum) + leb(maximum) + extra
    return b'\0asm\1\0\0\0\2' + leb(len(payload)) + payload + b'\0\4\3end'


class MemoryLimit(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temp.name)
        cls.tool = cls.root / 'rewrite'
        subprocess.run([os.environ.get('HOST_CC', 'cc'), '-Wall', '-Wextra', '-Werror',
                        '-DNATIVE_MEMORY_LIMIT_TOOL', str(ROOT / 'memory-limit.c'), '-o', str(cls.tool)], check=True)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def rewrite(self, data, valid=True):
        source, dest = self.root / 'input', self.root / 'output'
        source.write_bytes(data)
        dest.unlink(missing_ok=True)
        result = subprocess.run([str(self.tool), str(source), str(dest)], capture_output=True)
        self.assertEqual(result.returncode == 0, valid, result.stderr)
        self.assertEqual(source.read_bytes(), data)
        if valid:
            return dest.read_bytes()
        self.assertFalse(dest.exists())

    def test_preserves_code_and_other_sections(self):
        for flags in (5, 7):
            self.assertEqual(self.rewrite(module(flags=flags)), module(4194304, flags=flags))

    def test_section_length_crosses_leb_boundary(self):
        # 127-byte import payload grows to 128: both encoded lengths expand.
        extra = bytes(range(109))
        self.assertEqual(self.rewrite(module(extra=extra)), module(4194304, extra=extra))

    def test_all_truncations_before_complete_import_are_rejected(self):
        data = module()
        for length in range(len(data) - 6):
            self.rewrite(data[:length], False)

    def test_rejects_unexpected_or_invalid_memory(self):
        for data in (module(flags=3), module(flags=15), module(minimum=4194305),
                     module(maximum=0, minimum=1), module(maximum=1 << 49),
                     module().replace(b'env', b'bad'), b'\0asm\1\0\0\0\2' + b'\xff' * 10):
            self.rewrite(data, False)


if __name__ == '__main__':
    unittest.main()
