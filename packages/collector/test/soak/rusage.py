"""Print a macOS process's wakeup counts (package idle, then interrupt, both
since it started) and its physical memory footprint in bytes.

`ps` has no wakeup column and `top`'s IDLEW only counts wakeups from package
idle, which on a busy machine is near zero whatever the process does. The
kernel's per-process rusage (proc_pid_rusage, the counters Activity Monitor
shows) has both. Interrupt wakeups are the ones a timer causes, so they are
what the "no wakeups more often than the flush interval" budget is about.
The footprint is what Activity Monitor calls Memory: RSS without the shared
pages of the node binary and system libraries.

Usage: python3 rusage.py <pid>
"""

from __future__ import annotations

import ctypes
import sys

RUSAGE_INFO_V2 = 2
# rusage_info_v2 starts with a 16-byte UUID, then uint64 fields: user_time,
# system_time, pkg_idle_wkups, interrupt_wkups, pageins, wired_size,
# resident_size, phys_footprint, and so on (sys/resource.h).
PKG_IDLE_WKUPS = 2 + 2
INTERRUPT_WKUPS = 2 + 3
PHYS_FOOTPRINT = 2 + 7


def main() -> int:
    pid = int(sys.argv[1])
    libc = ctypes.CDLL("/usr/lib/libSystem.dylib", use_errno=True)
    info = (ctypes.c_uint64 * 64)()
    if libc.proc_pid_rusage(pid, RUSAGE_INFO_V2, ctypes.byref(info)) != 0:
        print(
            f"proc_pid_rusage failed for pid {pid}: errno {ctypes.get_errno()}",
            file=sys.stderr,
        )
        return 1
    print(info[PKG_IDLE_WKUPS], info[INTERRUPT_WKUPS], info[PHYS_FOOTPRINT])
    return 0


if __name__ == "__main__":
    sys.exit(main())
