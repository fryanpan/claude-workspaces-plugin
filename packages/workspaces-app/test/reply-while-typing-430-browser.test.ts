/**
 * Typing a reply at 430 wide, where the thread's card sits inline in the doc,
 * while an agent replies. The cases, and why each width is its own file, are
 * `reply-while-typing-cases.ts`.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeReplyTyping } from './reply-while-typing-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeReplyTyping(CHROME, 430);
