"""Temporary: which runs leave a Chrome profile, and which process wrote it back."""
import collections, glob, json, os, re, shutil, subprocess, sys, threading, time

arms = dict(a.split('=', 1) for a in sys.argv[1].split(','))
seconds = int(sys.argv[2]); workers = int(sys.argv[3]); trace = sys.argv[4] == 'trace'
TMP = '/tmp'
lock = threading.Lock()
stats = {a: collections.Counter() for a in arms}
walls = {a: [] for a in arms}
shown = collections.Counter()
end = time.time() + seconds
counter = iter(range(10**9))

def procs():
    out = {}
    for d in os.listdir('/proc'):
        if not d.isdigit(): continue
        try:
            s = open(f'/proc/{d}/stat').read(); r = s[s.rindex(')') + 2:].split()
            out[int(d)] = (r[0], int(r[1]), r[19])
        except OSError: pass
    return out

def cmd(pid):
    try: return open(f'/proc/{pid}/cmdline').read().replace('\0', ' ')
    except OSError: return ''

def one(arm, n):
    run = f'probe{arm}{n}'
    log = f'/tmp/strace-{run}'
    argv = ['bun', f'{arms[arm]}/scripts/ui-shot.ts', '--url', 'data:text/html,<title>hang</title>',
            '--wait-for', '#never-matches', '--timeout', '300', '--eval', '1']
    if trace: argv = ['strace', '-f', '-ttt', '-s', '200', '-o', log,
                      '-e', 'trace=mkdir,mkdirat,rmdir,unlinkat,kill,exit_group', *argv]
    env = {**os.environ, 'CW_UI_SHOT_RUN_ID': run, 'CW_CHROME_WATCHDOG': '0', 'TMPDIR': TMP}
    t0 = time.time()
    p = subprocess.Popen(argv, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    tree = {}
    while p.poll() is None:
        ps = procs(); kids = {p.pid}; grew = True
        while grew:
            grew = False
            for pid, (st, pp, start) in ps.items():
                if pp in kids and pid not in kids: kids.add(pid); grew = True
        for k in kids - {p.pid}:
            c = cmd(k)
            if c: tree[k] = (ps[k][2], c)
        time.sleep(0.03)
    t1 = time.time(); err = p.stderr.read()
    outlived = {}
    while time.time() - t1 < 1.5:
        ps = procs()
        for k, (start, c) in tree.items():
            if k in ps and ps[k][2] == start and ps[k][0] != 'Z': outlived[k] = round((time.time() - t1) * 1000)
        time.sleep(0.01)
    left = glob.glob(f'{TMP}/cw-ui-shot-{run}-*')
    with lock:
        s = stats[arm]; s['runs'] += 1; walls[arm].append(t1 - t0)
        if p.returncode != 1 or 'never matched' not in err: s['odd exit'] += 1
        if 'relaunching' in err: s['relaunched'] += 1
        if outlived: s['a Chrome process outlived the run'] += 1
        if left: s['PROFILE LEFT'] += 1
        chrome = {k: v for k, v in tree.items() if 'chrom' in v[1]}
        if shown['tree' + arm] < 1:
            shown['tree' + arm] += 1
            for q in procs():
                if 'crashpad_handler' in cmd(q): print('CRASHPAD', cmd(q)[:400]); break
            for k, v in chrome.items():
                print(f'TREE {arm} {k} carries_profile={"cw-ui-shot-" + run in v[1]} {v[1][:90]} ... {" ".join(re.findall(r"--type=\S+|--utility-sub-type=\S+|\S*cw-ui-shot-\S+", v[1]))}')
        s['chrome procs seen'] += len(chrome)
        s['chrome procs without the profile path'] += sum(f'cw-ui-shot-{run}' not in v[1] for v in chrome.values())
        if left:
            print(f'--- LEFT {arm} {run} exit={p.returncode} wall={t1 - t0:.2f}s dirs={left} stderr={err.strip()[-200:]!r}')
            for k, ms in outlived.items(): print(f'   outlived by {ms}ms: {k}', *re.findall(r'--type=\S+|--utility-sub-type=\S+', tree[k][1]))
            for l in left:
                for root, ds, fs in os.walk(l):
                    for f in [''] + fs:
                        q = os.path.join(root, f)
                        try: st = os.lstat(q); print(f'   {(st.st_ctime - t1) * 1000:+8.0f}ms {st.st_size:7d} {q}')
                        except OSError: pass
            if trace:
                prof = left[0]; lines = open(log).read().splitlines()
                gone = [i for i, l in enumerate(lines) if f'"{prof}"' in l and 'rmdir' in l.lower() or ('AT_REMOVEDIR' in l and prof.split('/')[-1] + '"' in l)]
                print(f'   STRACE top-level removals at lines {gone} of {len(lines)}')
                at = gone[0] if gone else max(0, len(lines) - 40)
                for l in lines[max(0, at - 3):at + 40]: print('   |', l[:230])
        sys.stdout.flush()
    for l in left: shutil.rmtree(l, ignore_errors=True)
    if os.path.exists(log): os.remove(log)

def work():
    while time.time() < end:
        n = next(counter); one(list(arms)[n % len(arms)], n)

ts = [threading.Thread(target=work) for _ in range(workers)]
[t.start() for t in ts]; [t.join() for t in ts]
for a in arms:
    w = sorted(walls[a]); print('RESULT', a, 'trace' if trace else 'plain', json.dumps(stats[a]), f'median wall {w[len(w) // 2]:.2f}s')
