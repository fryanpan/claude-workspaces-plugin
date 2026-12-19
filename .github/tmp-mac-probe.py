"""Temporary: the same question on macOS, with the watchdog on as a developer has it."""
import glob, os, re, subprocess, sys, tempfile, threading, time, shutil
arms = dict(a.split('=', 1) for a in sys.argv[1].split(',')); seconds = int(sys.argv[2]); workers = int(sys.argv[3])
TMP = os.environ.get('TMPDIR', tempfile.gettempdir()).rstrip('/')
lock = threading.Lock(); res = {a: [0, 0, 0, []] for a in arms}; end = time.time() + seconds; it = iter(range(10**9)); shown = set()
def ps(): return subprocess.run(['ps', '-Aww', '-o', 'pid=,ppid=,stat=,command='], capture_output=True, text=True).stdout.splitlines()
def one(arm, n):
    run = f'mac{arm}{n}'
    argv = ['bun', f'{arms[arm]}/scripts/ui-shot.ts', '--url', 'data:text/html,<title>hang</title>', '--wait-for', '#never-matches', '--timeout', '1500', '--eval', '1']
    t0 = time.time()
    p = subprocess.Popen(argv, env={**os.environ, 'CW_UI_SHOT_RUN_ID': run}, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    mine = {}
    while p.poll() is None:
        if arm in shown and n > 5: time.sleep(0.02); continue
        rows = [(int(a[0]), int(a[1]), a[3]) for a in (l.split(None, 3) for l in ps()) if len(a) == 4]
        kids = {p.pid}
        for _ in range(5): kids |= {q for q, pp, c in rows if pp in kids}
        for q, pp, c in rows:
            if q != p.pid and (q in kids or f'cw-ui-shot-{run}-' in c) and 'hrom' in c: mine[q] = (pp, c)
        time.sleep(0.05)
    wall = time.time() - t0; err = p.stderr.read(); time.sleep(1.5)
    left = glob.glob(f'{TMP}/cw-ui-shot-{run}-*')
    with lock:
        r = res[arm]; r[0] += 1; r[3].append(wall)
        if left: r[1] += 1
        if 'never matched' not in err: r[2] += 1; print('ODD', arm, err[-200:])
        if arm not in shown and len(mine) > 3:
            shown.add(arm)
            for q, (pp, c) in mine.items(): print('TREE', arm, q, pp, f'has={"cw-ui-shot-" + run in c}', c[-0:60], '...', *re.findall(r'--type=\S+|--utility-sub-type=\S+|\S*cw-ui-shot-\S+', c))
        if left: print('LEFT', arm, run, [os.path.relpath(os.path.join(a, f), left[0]) for a, _, fs in os.walk(left[0]) for f in fs][:8])
        sys.stdout.flush()
    for l in left: shutil.rmtree(l, ignore_errors=True)
def work():
    while time.time() < end:
        n = next(it); one(list(arms)[n % len(arms)], n)
ts = [threading.Thread(target=work) for _ in range(workers)]; [t.start() for t in ts]; [t.join() for t in ts]
for a, (n, l, odd, w) in res.items(): w.sort(); print(f'RESULT mac {a} runs={n} LEFT={l} odd={odd} median wall {w[len(w)//2]:.2f}s')
