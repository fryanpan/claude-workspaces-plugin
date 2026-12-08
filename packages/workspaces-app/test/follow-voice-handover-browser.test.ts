/**
 * A spoken answer is said on the page a follow moved the asker to, without a
 * tap. The cases, and why this is its own file, are `follow-voice-cases.ts`.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeFollowVoice } from './follow-voice-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeFollowVoice(CHROME, 'handover');
