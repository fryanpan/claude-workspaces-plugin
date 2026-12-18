import { it } from 'bun:test';
(globalThis as unknown as { startProf: () => void }).startProf();
it('starts the profiler', () => {});
