import { afterAll, beforeAll, beforeEach } from 'bun:test';
console.log('PRE loaded; suite preloaded =', process.env.CW_TEST_SUITE_PRELOADED, 'main', Bun.main);
beforeAll(() => console.log('PRE beforeAll main=', Bun.main));
afterAll(() => console.log('PRE afterAll main=', Bun.main));
beforeEach(() => {
  console.log('PRE beforeEach main=', Bun.main, 'stack=', String(new Error().stack).split('\n').slice(1, 4).join('|'));
});
const real = Bun.spawnSync;
(Bun as unknown as Record<string, unknown>).spawnSync = (...a: unknown[]) => {
  console.log('TRAP main=', Bun.main, 'stack', String(new Error().stack));
  throw new Error(`trap ${String(a[0])} ${typeof real}`);
};
