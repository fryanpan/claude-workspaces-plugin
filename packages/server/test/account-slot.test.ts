import { describe, expect, test } from 'bun:test';
import { accountScript, accountSlot } from '../src/account-slot.ts';

describe('the account chip on a page the server writes', () => {
  test('names the build’s own file, and the plain one without a build', () => {
    expect(accountScript({ 'account.js': 'account-0123abcd.js' })).toContain(
      'src="/app/account-0123abcd.js"',
    );
    expect(accountScript()).toContain('src="/app/account.js"');
  });

  test('holds the chip’s place at its full size', () => {
    expect(accountSlot()).toContain('width:36px;height:36px');
  });
});
