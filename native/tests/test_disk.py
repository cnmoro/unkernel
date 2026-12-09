# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
import importlib.util
import json
from pathlib import Path
import struct
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("disk", Path(__file__).parents[1] / "disk.py")
disk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(disk)


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.folder = self.root / "source"
        self.folder.mkdir()
        self.manifest = {"version": 2, "size": 4096 * 8, "identity": "unkernel-folder-v2 size=32768 bs=4096", "uid": "fixture"}
        self.save_manifest()
        self.dest = self.root / "disk.img"

    def tearDown(self):
        self.temp.cleanup()

    def save_manifest(self):
        (self.folder / "disk.json").write_text(json.dumps(self.manifest))

    def tx(self, name, puts, dels=(), gen=1):
        data = struct.pack("<4I", 0x3144574b, len(puts), len(dels), gen)
        data += b"".join(struct.pack("<I", n) for n, _ in puts)
        data += b"".join(struct.pack("<I", n) for n in dels)
        data += b"".join(bytes([v]) * 4096 for _, v in puts)
        (self.folder / name).write_bytes(data)

    def run_import(self):
        return disk.publish(self.folder, self.dest, disk.import_folder)

    def test_checkpoint_tail_and_deleted_block(self):
        cp = "12345678-1234-1234-1234-123456789abc"
        self.manifest["checkpoint"] = {"id": cp, "next": 3, "parts": 1, "gen": 7}
        self.save_manifest()
        self.tx(f"checkpoint-{cp}-0.kwc", [(0, 10), (2, 20)], gen=7)
        self.tx("0000000003.kwd", [(3, 30)], [2], gen=8)
        (self.folder / "0000000004.kwd").touch()  # interrupted final create
        (self.folder / "0000000000.kwd").write_bytes(b"obsolete; ignored")
        self.assertEqual(self.run_import(), 32768)
        data = self.dest.read_bytes()
        self.assertEqual(data[:4096], bytes([10]) * 4096)
        self.assertEqual(data[8192:12288], bytes(4096))
        self.assertEqual(data[12288:16384], bytes([30]) * 4096)

    def test_missing_transaction_rejected_without_publishing(self):
        self.tx("0000000001.kwd", [(0, 1)])
        with self.assertRaises(ValueError): self.run_import()
        self.assertFalse(self.dest.exists())
        self.assertEqual(list(self.root.glob('.unkernel-import-*')), [])

    def test_truncated_transaction(self):
        self.tx("0000000000.kwd", [(0, 1)])
        p = self.folder / "0000000000.kwd"
        p.write_bytes(p.read_bytes()[:-1])
        with self.assertRaises(ValueError): self.run_import()

    def test_out_of_range_block(self):
        self.tx("0000000000.kwd", [(8, 1)])
        with self.assertRaises(ValueError): self.run_import()

    def test_existing_destination_untouched(self):
        self.dest.write_bytes(b"keep")
        with self.assertRaises(FileExistsError): self.run_import()
        self.assertEqual(self.dest.read_bytes(), b"keep")

    def test_source_is_unchanged(self):
        self.tx("0000000000.kwd", [(0, 1)])
        before = {p.name: p.read_bytes() for p in self.folder.iterdir()}
        self.run_import()
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.folder.iterdir()})

    def test_symlink_source_rejected(self):
        target = self.root / 'elsewhere'; target.write_bytes(b'not disk data')
        try: (self.folder / '0000000000.kwd').symlink_to(target)
        except OSError: self.skipTest('symlinks unavailable')
        with self.assertRaises(ValueError): self.run_import()

    def test_sparse_image(self):
        src = self.root / 'template.kwsparse'
        src.write_bytes(struct.pack('<8sQIIQ', b'KWSPARS1', 32768, 4096, 1, 7) + b'a' * 4096)
        disk.publish(src, self.dest, disk.import_sparse)
        self.assertEqual(self.dest.read_bytes(), bytes(7 * 4096) + b'a' * 4096)


if __name__ == '__main__': unittest.main()
