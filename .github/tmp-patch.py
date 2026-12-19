"""Temporary: make a tree's chrome-profile.ts log every ps listing."""
import sys
p = sys.argv[1] + '/scripts/chrome-profile.ts'; s = open(p).read()
log = '''
  require('node:fs').appendFileSync(process.env.CW_PROBE_LOG ?? '/dev/null', `${Date.now()} status=${ps.status} signal=${ps.signal} err=${ps.error} len=${ps.stdout?.length} lines=${ps.stdout?.split('\\\\n').length} endsnl=${ps.stdout?.endsWith('\\\\n')} exists=${existsSync(profile_())} stderr=${ps.stderr} \\\\n${(ps.stdout ?? '').split('\\\\n').filter((l) => /hrom|ps -A/.test(l)).map((l) => '      ' + l.slice(0, 70) + ' ... ' + (/\\\\S*cw-ui-shot-\\\\S*/.exec(l)?.[0] ?? 'NO PATH')).join('\\\\n')}\\\\n`);
'''.replace('\\\\', '\\').replace('profile_()', "'/nonexistent'")
for mark in ('    if (ps.status !== 0)', '  return ps.status === 0'):
    if mark in s: s = s.replace(mark, log + mark, 1); break
else: raise SystemExit('no mark')
open(p, 'w').write(s)
