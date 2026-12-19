"""Temporary: SIGINT a hanging run, and follow every Chrome process by /proc until the dust settles."""
import glob, os, signal, subprocess, sys, time, shutil, re
root, label, N = sys.argv[1], sys.argv[2], int(sys.argv[3]); bad = 0; printed = 0; waits = []
def rd(p):
    try: return open(p).read()
    except OSError: return None
def look(pid):
    s = rd(f'/proc/{pid}/stat')
    if s is None: return 'gone'
    try: ts = ''.join(sorted((rd(f'/proc/{pid}/task/{t}/stat') or ') ?').rsplit(')', 1)[1].split()[0] for t in os.listdir(f'/proc/{pid}/task')))
    except OSError: ts = '?'
    return f'leader={s.rsplit(")", 1)[1].split()[0]} cmdline={"yes" if rd(f"/proc/{pid}/cmdline") else "EMPTY"} threads={ts}'
for n in range(N):
    run = f'tl{label}{n}'; plog = f'/tmp/plog-{run}'
    p = subprocess.Popen(['bun', f'{root}/scripts/ui-shot.ts', '--url', 'data:text/html,<title>hang</title>', '--wait-for', '#never', '--timeout', '60000', '--eval', '1'],
        env={**os.environ, 'CW_UI_SHOT_RUN_ID': run, 'CW_CHROME_WATCHDOG': '0', 'CW_PROBE_LOG': plog}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    t0 = time.time(); mine = {}
    while time.time() - t0 < (0.25 + (n % 8) * 0.15) or not mine:
        for d in os.listdir('/proc'):
            if d.isdigit():
                c = rd(f'/proc/{d}/cmdline') or ''
                if f'cw-ui-shot-{run}-' in c: mine[int(d)] = (re.findall(r'--utility-sub-type=\w+|--type=\w+|crashpad_handler', c) or ['main'])[-1]
        time.sleep(0.01)
    subprocess.run(['sh', '-c', f'echo SIGINT AT {time.time()*1000:.0f} >> {plog}']); p.send_signal(signal.SIGINT); t1 = time.time(); last = {}; log = []
    done = None; ex = None
    while time.time() - t1 < 5:
        now = (time.time() - t1) * 1000
        if done is None and p.poll() is not None: done = now; log.append((now, 'RUN EXITED', ''))
        e = bool(glob.glob(f'/tmp/cw-ui-shot-{run}-*'))
        if e != ex: log.append((now, 'PROFILE', 'present' if e else 'absent')); ex = e
        for q in mine:
            v = look(q)
            if last.get(q) != v: log.append((now, f'{q} {mine[q]}', v)); last[q] = v
        if done is not None and now > done + 700: break
    waits.append(done)
    if ex:
        bad += 1
        if printed < 3:
            printed += 1; print(f'--- LEFT {run}')
            for t, w, v in log:
                if 'PROFILE' in w or 'RUN' in w or 'network' in w or 'main' in w or 'crashpad' in w: print(f'   {t:7.1f}ms {w}: {v}')
    if ex and printed <= 3: print(rd(plog) or 'NO LOG')
    for l in glob.glob(f'/tmp/cw-ui-shot-{run}-*'): shutil.rmtree(l, ignore_errors=True)
waits.sort(); print(f'RESULT sigint {label}: {bad} of {N} left a profile; median exit {waits[len(waits)//2]:.0f}ms')
