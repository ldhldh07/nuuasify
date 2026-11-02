"""Kernel-charged physical footprint for an explicitly owned app coalition.

Uses Apple's private libproc diagnostic SPI PROC_PIDCOALITIONINFO (20).
Fail closed when membership cannot be verified; never sum every WebKit process.
"""
import argparse
import ctypes
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import subprocess
import time


parser = argparse.ArgumentParser()
parser.add_argument("--pid", type=int, required=True)
parser.add_argument("--bundle", type=Path, required=True)
args = parser.parse_args()
library = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
library.proc_pidinfo.argtypes = [
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_uint64,
    ctypes.c_void_p,
    ctypes.c_int,
]
library.proc_pidinfo.restype = ctypes.c_int
library.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
library.proc_pid_rusage.restype = ctypes.c_int


class ResourceUsage(ctypes.Structure):
    # sys/resource.h: rusage_info_v0, available since macOS 10.9.
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [
        (field, ctypes.c_uint64) for field in [
            "user_time", "system_time", "idle_wakeups", "interrupt_wakeups",
            "pageins", "wired_size", "resident_size", "physical_footprint",
            "process_start", "process_exit",
        ]
    ]


assert ctypes.sizeof(ResourceUsage) == 96 and ResourceUsage.physical_footprint.offset == 72


def resource_usage(pid):
    usage = ResourceUsage()
    result = library.proc_pid_rusage(pid, 0, ctypes.byref(usage))
    assert result == 0, f"Cannot read kernel physical footprint for pid={pid}, errno={ctypes.get_errno()}"
    assert usage.process_start and not usage.process_exit, "Process exited during sample"
    return usage


def coalition(pid):
    data = (ctypes.c_uint64 * 5)()
    size = library.proc_pidinfo(pid, 20, 0, data, ctypes.sizeof(data))
    return tuple(data[:2]) if size == 40 and all(data[:2]) else None


def members():
    group = coalition(args.pid)
    assert group and group != coalition(os.getpid()), "App has no distinct diagnostic coalition"
    result = []
    output = subprocess.check_output(["/bin/ps", "-axo", "pid=,comm="], text=True)
    for line in output.splitlines():
        pid, executable = line.strip().split(None, 1)
        pid = int(pid)
        if coalition(pid) != group:
            continue
        assert executable.startswith(str(args.bundle) + "/") or any(
            part in executable for part in [
                "/WebKit.framework/", "/Metal.framework/", "/AudioToolbox.framework/",
                # macOS 27 starts this Apple XPC service inside WebKit's app coalition.
                "/CascadeSets.framework/",
                "/SafariPlatformSupport.framework/",
            ]
        ), f"Unrecognized app coalition member: pid={pid}, executable={executable}, coalition={group}"
        if any(part in executable for part in ["/CascadeSets.framework/", "/SafariPlatformSupport.framework/"]):
            # Verify the executable's Apple signature. The system Safari helper
            # has a legacy resource envelope, so do not validate its bundle resources.
            subprocess.run([
                "/usr/bin/codesign", "--verify", "--ignore-resources", "-R=anchor apple", executable,
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=5)
        result.append((pid, executable))
    assert (args.pid, str(args.bundle / "Contents/MacOS/nuuasify")) in result, "Owned app identity changed"
    return sorted(result)


started_at = datetime.now(timezone.utc).isoformat()
started = time.monotonic()
before = members()
usages = [(pid, executable, resource_usage(pid)) for pid, executable in before]
assert members() == before, "App process set changed during sample"
for pid, _, usage in usages:
    assert resource_usage(pid).process_start == usage.process_start, "PID identity changed during sample"

# Sum kernel ledger charges, not unique physical pages, RSS, or the footprint
# CLI's process-set calculation. Both runtimes use this exact same metric.
print(json.dumps({
    "footprintBytes": sum(usage.physical_footprint for _, _, usage in usages),
    "measurementAPI": "proc_pid_rusage/RUSAGE_INFO_V0/ri_phys_footprint",
    "startedAt": started_at,
    "sweepSeconds": time.monotonic() - started,
    "coalition": coalition(args.pid),
    "processes": [
        {
            "pid": pid,
            "name": Path(executable).name,
            "executable": executable,
            "processStart": usage.process_start,
            "footprintBytes": usage.physical_footprint,
        }
        for pid, executable, usage in usages
    ],
}))
