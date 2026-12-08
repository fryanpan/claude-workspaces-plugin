/**
 * Four spoken answers back to back all play, in order, whole, when
 * the reader is mid-sentence when they arrive, and finishes after the last one. The cases, and why each way is its own file, are
 * `lead-chat-voice-burst-cases.ts`.
 *
 * audit: no-text — the driver reads a running page; nothing here reads a
 * source file, a bundle or a stylesheet.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeBurst } from './lead-chat-voice-burst-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeBurst(CHROME, 'talking');
