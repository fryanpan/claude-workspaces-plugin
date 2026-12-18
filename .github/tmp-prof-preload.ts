import { afterAll } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
const s = new Session();
s.connect();
(globalThis as unknown as { startProf: () => void }).startProf = () => {
  s.post('Profiler.enable');
  s.post('Profiler.setSamplingInterval', { interval: 500 });
  s.post('Profiler.start');
};
afterAll(() => {
  s.post('Profiler.stop', (_e: unknown, r: { profile?: unknown } | undefined) => {
    if (r?.profile) writeFileSync(process.env.PROF_OUT ?? '/dev/null', JSON.stringify(r.profile));
  });
});
