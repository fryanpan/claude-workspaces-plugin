/**
 * `account.js`: the account chip on a page whose own script does not carry it
 * (the server's `account-slot.ts` writes both the tag and the chip's place).
 * A doc and a board have it in their own bundles.
 */
import { startAccount } from './account/account-element.ts';

startAccount();
