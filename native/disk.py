#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
"""Offline import of a stopped browser disk into an independently owned raw image."""
import argparse
import gzip
import json
import os
from pathlib import Path
import re
import struct
import tempfile

BLOCK = 4096
TX = re.compile(r"([0-9]{10})\.kwd\Z")


def integer(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise ValueError("invalid integer in disk metadata")
    return value


def size_value(value):
    value = integer(value, BLOCK, 1024**4)
    if value % BLOCK:
        raise ValueError("disk size is not block aligned")
    return value


def signature(path):
    st = path.stat(follow_symlinks=False)
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"not a regular disk file: {path}")
    return st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def import_folder(folder, out):
    folder = Path(folder)
    manifest_path = folder / "disk.json"
    before = signature(manifest_path)
    raw = manifest_path.read_bytes()
    metadata = json.loads(raw)
    if not isinstance(metadata, dict) or not isinstance(metadata.get("uid"), str) or not metadata["uid"]:
        raise ValueError("invalid disk identity")
    legacy = re.fullmatch(r"unkernel-folder-v1 size=(\d+) bs=4096", metadata.get("identity", ""))
    if legacy and "version" not in metadata:
        size = size_value(int(legacy[1]))
    else:
        size = size_value(metadata.get("size"))
        if metadata.get("version") != 2 or metadata.get("identity") != f"unkernel-folder-v2 size={size} bs=4096":
            raise ValueError("unsupported folder disk manifest")
    out.truncate(size)
    snapshots = {}
    def apply(name, generation=None, seen=None):
        path = folder / name
        snapshots[name] = signature(path)
        with path.open("rb") as file:
            header = file.read(16)
            if len(header) != 16:
                raise ValueError(f"truncated transaction: {name}")
            magic, puts, dels, gen = struct.unpack("<4I", header)
            expected = 16 + (puts + dels) * 4 + puts * BLOCK
            if magic != 0x3144574B or puts + dels > size // BLOCK or expected != snapshots[name][1]:
                raise ValueError(f"invalid transaction: {name}")
            if generation is not None and (gen != generation or dels or not 0 < puts <= 8192):
                raise ValueError(f"invalid checkpoint: {name}")
            # Stream the index; never allocate from an untrusted record count.
            data_start = 16 + (puts + dels) * 4
            for i in range(puts + dels):
                file.seek(16 + i * 4)
                index_raw = file.read(4)
                if len(index_raw) != 4:
                    raise ValueError(f"truncated index: {name}")
                block, = struct.unpack("<I", index_raw)
                if block >= size // BLOCK or (seen is not None and block in seen):
                    raise ValueError(f"invalid/duplicate checkpoint block: {name}")
                if seen is not None:
                    seen.add(block)
                if i < puts:
                    file.seek(data_start + i * BLOCK)
                    data = file.read(BLOCK)
                    if len(data) != BLOCK:
                        raise ValueError(f"truncated block: {name}")
                else:
                    data = bytes(BLOCK)
                out.seek(block * BLOCK)
                out.write(data)
        return gen
    seq = 0
    checkpoint = metadata.get("checkpoint")
    if checkpoint is not None:
        if not isinstance(checkpoint, dict) or not re.fullmatch(r"[0-9a-f-]{36}", checkpoint.get("id", "")):
            raise ValueError("invalid checkpoint identity")
        seq = integer(checkpoint.get("next"), 1, 9_999_999_999)
        parts = integer(checkpoint.get("parts"), 0, (size // BLOCK + 8191) // 8192)
        gen = integer(checkpoint.get("gen"), 0, 0xffffffff)
        seen = set()
        for i in range(parts):
            apply(f"checkpoint-{checkpoint['id']}-{i}.kwc", gen, seen)
    names = sorted(p.name for p in folder.iterdir() if TX.fullmatch(p.name) and int(p.stem) >= seq)
    for i, name in enumerate(names):
        if int(Path(name).stem) != seq:
            raise ValueError(f"missing transaction before {name}")
        if signature(folder / name)[1] == 0 and i == len(names) - 1:
            snapshots[name] = signature(folder / name)
            break
        apply(name)
        seq += 1
    if not seq:
        raise ValueError("uninitialized browser disk; no filesystem to import")
    # Browser writable locks and OS advisory locks do not interoperate. Require a
    # stopped source and detect changes during import instead of claiming a lock.
    for name, snap in snapshots.items():
        if signature(folder / name) != snap:
            raise ValueError("source changed during import; shut down the browser guest first")
    if signature(manifest_path) != before or manifest_path.read_bytes() != raw:
        raise ValueError("source manifest changed during import")
    now_names = sorted(p.name for p in folder.iterdir() if TX.fullmatch(p.name) and int(p.stem) >= (checkpoint['next'] if checkpoint else 0))
    if now_names != names:
        raise ValueError("source transactions changed during import")
    return size


def import_sparse(source, out):
    path = Path(source)
    with path.open("rb") as file:
        compressed = file.read(2) == b"\x1f\x8b"
    opener = gzip.open if compressed else open
    with opener(path, "rb") as file:
        header = file.read(24)
        if len(header) != 24:
            raise ValueError("truncated kwsparse header")
        magic, size, block_size, count = struct.unpack("<8sQII", header)
        size_value(size)
        if magic != b"KWSPARS1" or block_size != BLOCK or count > size // BLOCK:
            raise ValueError("unsupported kwsparse image")
        # Temporary index file avoids unbounded RAM for large sparse images.
        with tempfile.TemporaryFile() as index:
            prev = -1
            for _ in range(count):
                raw = file.read(8)
                if len(raw) != 8:
                    raise ValueError("truncated sparse index")
                block, = struct.unpack("<Q", raw)
                if block <= prev or block >= size // BLOCK:
                    raise ValueError("invalid sparse block")
                index.write(raw); prev = block
            out.truncate(size); index.seek(0)
            for _ in range(count):
                block, = struct.unpack("<Q", index.read(8))
                data = file.read(BLOCK)
                if len(data) != BLOCK:
                    raise ValueError("truncated sparse data")
                out.seek(block * BLOCK); out.write(data)
            if file.read(1):
                raise ValueError("trailing sparse data")
    return size


def publish(source, destination, importer):
    destination = Path(destination).absolute()
    if destination.exists():
        raise FileExistsError(f"destination exists: {destination}")
    fd, temporary = tempfile.mkstemp(prefix=".unkernel-import-", dir=destination.parent)
    try:
        with os.fdopen(fd, "w+b") as out:
            if os.name == 'nt':
                import ctypes
                from ctypes import wintypes
                import msvcrt
                kernel = ctypes.WinDLL('kernel32', use_last_error=True)
                control = kernel.DeviceIoControl
                control.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
                                    ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
                control.restype = wintypes.BOOL
                returned = wintypes.DWORD()
                if not control(msvcrt.get_osfhandle(out.fileno()), 0x900C4, None, 0, None, 0, ctypes.byref(returned), None):
                    raise ctypes.WinError(ctypes.get_last_error())
            size = importer(source, out)
            out.flush(); os.fsync(out.fileno())
        # Atomic no-clobber publication on the same filesystem.
        os.link(temporary, destination)
        if os.name == "posix":
            parent = os.open(destination.parent, os.O_RDONLY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
        return size
    finally:
        os.unlink(temporary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=["folder", "kwsparse"])
    parser.add_argument("source", help="stopped disk's unkernel-data directory, or kwsparse template")
    parser.add_argument("destination", help="new raw disk image; never overwrites an existing file")
    args = parser.parse_args()
    size = publish(args.source, args.destination, import_folder if args.kind == "folder" else import_sparse)
    print(f"Imported {size} bytes into {args.destination}; source left unchanged")


if __name__ == "__main__":
    main()
