import { afterAll } from 'bun:test';
import { Session } from 'node:inspector';
import { writeFileSync } from 'node:fs';
const s = new Session();
s.connect();
s.post('Profiler.enable');
s.post('Profiler.setSamplingInterval', { interval: 500 });
s.post('Profiler.start');
const save = () => {
  s.post('Profiler.stop', (_e: unknown, r: { profile?: unknown } | undefined) => {
    if (r?.profile) writeFileSync(process.env.PROF_OUT ?? '/dev/null', JSON.stringify(r.profile));
  });
};
process.on('exit', save);
afterAll(save);
