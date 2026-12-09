#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Disable costly shader optimization in the pinned native-only Android driver."""
import hashlib
from pathlib import Path
import sys

source, destination = map(Path, sys.argv[1:])
if source.resolve() == destination.resolve():
    raise SystemExit('The native driver output must differ from its source')
data = bytearray(source.read_bytes())
if hashlib.sha256(data).hexdigest() != '9a34854e6b673b85b891a169c90ff606dc06c9cd77d89d166752f1ef4f572dd6':
    raise SystemExit('Unknown SwiftShader driver: review its symbols and instructions before updating this patch')
# LineageOS 24.0-20261129 ARM64, build ID 95e0bad841a1591c3894184f21f746c4.
# .gnu_debugdata identifies rr::getPragmaState(rr::IntegerPragmaOption) at
# 0x9f333c. Its sole supported integer option is OptimizationLevel. The valid
# option's return at 0x9f33b8 loads the level from TLS; return zero instead.
# ELF PT_LOAD maps this address to the identical file offset. Preserve TLS
# initialization, the invalid-option path and the function's stack/unwind ABI.
offset = 0x9f33b8
assert data[offset:offset + 4] == bytes.fromhex('200540b9')  # ldr w0, [x9, #4]
data[offset:offset + 4] = bytes.fromhex('00008052')  # mov w0, #0
assert hashlib.sha256(data).hexdigest() == '9dbc2579850b72e79058e8dc933a1e25cbaf9d01030dc6d63e8826c6d24cc7c4'
destination.parent.mkdir(parents=True, exist_ok=True)
destination.write_bytes(data)
destination.chmod(0o644)
