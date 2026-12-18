/** Probe only: this file must fail, by name, for what it leaves behind. */
import { expect, it } from 'vitest';

it('passes, and leaves a global nobody can remove', () => {
  Object.defineProperty(globalThis, 'saltmarshStuck', { value: 1, configurable: false });
  expect(Reflect.get(globalThis, 'saltmarshStuck')).toBe(1);
});
