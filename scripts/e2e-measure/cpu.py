# Temporary measurement: CPU seconds by kind of process. Removed before merge.
import collections
import os
import re
import signal
import sys
import time

seen = {}
stop = []
signal.signal(signal.SIGTERM, lambda *_: stop.append(1))


def kind(cmd):
    m = re.search(r"--type=([a-z-]+)", cmd)
    if m:
        sub = re.search(r"--utility-sub-type=([\w.]+)", cmd)
        return "chrome " + m[1] + (" " + sub[1] if sub else "")
    if "user-data-dir" in cmd:
        return "chrome browser"
    if "build.ts" in cmd:
        return "bun build.ts"
    if re.search(r"driver\.ts", cmd):
        return "bun driver"
    if "vitest" in cmd:
        return "vitest"
    return cmd.split(" ")[0].split("/")[-1][:20]


def total():
    v = [int(x) for x in open("/proc/stat").readline().split()[1:]]
    return sum(v[:3]) + sum(v[5:8]), v[3], v[4]


t0 = time.time()
b0, i0, w0 = total()
while not stop:
    for p in os.listdir("/proc"):
        if not p.isdigit():
            continue
        try:
            s = open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()
            cpu = int(s[11]) + int(s[12])
            old = seen.get((p, s[19]))
            k = old[0] if old and old[2] > 5 else None
            if k is None:
                k = kind(open(f"/proc/{p}/cmdline").read().replace("\0", " "))
            seen[(p, s[19])] = (k, cpu, (old[2] if old else 0) + 1)
        except (OSError, IndexError):
            pass
    time.sleep(0.15)
b1, i1, w1 = total()
tot = collections.Counter()
n = collections.Counter()
for k, c, _ in seen.values():
    tot[k] += c / 100
    n[k] += 1
print(
    "E2ECPU wall %.1f busy %.1f idle %.1f iowait %.1f"
    % (time.time() - t0, (b1 - b0) / 100, (i1 - i0) / 100, (w1 - w0) / 100)
)
for k, v in tot.most_common(16):
    print("E2ECPU %8.1f n%4d %s" % (v, n[k], k))
sys.stdout.flush()
