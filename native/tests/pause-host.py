# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Pause and resume one disposable test VM process, never the host computer."""
import os
import signal
import sys
import time
pid = int(sys.argv[1])
if os.name == 'nt':
    import ctypes as c
    kernel = c.WinDLL('kernel32', use_last_error=True)
    ntdll = c.WinDLL('ntdll')
    kernel.OpenProcess.argtypes = [c.c_ulong, c.c_int, c.c_ulong]
    kernel.OpenProcess.restype = c.c_void_p
    kernel.CloseHandle.argtypes = [c.c_void_p]
    ntdll.NtSuspendProcess.argtypes = ntdll.NtResumeProcess.argtypes = [c.c_void_p]
    handle = kernel.OpenProcess(0x0800, 0, pid)
    if not handle:
        raise c.WinError(c.get_last_error())
    try:
        if ntdll.NtSuspendProcess(handle) != 0:
            raise RuntimeError('NtSuspendProcess failed')
        try:
            time.sleep(3)
        finally:
            if ntdll.NtResumeProcess(handle) != 0:
                raise RuntimeError('NtResumeProcess failed')
    finally:
        kernel.CloseHandle(handle)
else:
    os.kill(pid, signal.SIGSTOP)
    try:
        time.sleep(3)
    finally:
        os.kill(pid, signal.SIGCONT)
