/**
 * A voice message names the exact task tab, thread, goal panel, settings pane
 * and library list it was said on. The cases, and why this is its own file,
 * are `follow-voice-cases.ts`.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeFollowVoice } from './follow-voice-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeFollowVoice(CHROME, 'exact');
