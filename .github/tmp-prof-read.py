import json, sys, collections
p = json.load(open(sys.argv[1]))
nodes = {n['id']: n for n in p['nodes']}
parent = {c: n['id'] for n in p['nodes'] for c in n.get('children', [])}
own = collections.Counter()
for sid, dt in zip(p['samples'], p['timeDeltas']): own[sid] += dt
def name(n):
    f = n['callFrame']; u = f['url'].split('claude-workspaces-plugin/')[-1].replace('file://','')
    u = u.split('/node_modules/')[-1] if 'node_modules' in u else u
    return f"{f['functionName'] or '(anon)'} {u}:{f['lineNumber']}"
selft, incl = collections.Counter(), collections.Counter()
for i, t in own.items():
    selft[name(nodes[i])] += t
    seen = set(); at = i
    while at is not None:
        k = name(nodes[at])
        if k not in seen: seen.add(k); incl[k] += t
        at = parent.get(at)
tot = sum(own.values())
print(f"total {tot/1e6:.2f}s")
for title, c, n in (('self', selft, 45), ('inclusive', incl, 110)):
    print('--', title)
    for k, v in c.most_common(n): print(f"{v/1e3:9.0f}ms {k}")
