/**
 * A voice message names the board tab, the task panel, the doc section and
 * the mock section it was said on, and a spoken answer survives a follow
 * moving the page. The cases, and why this is its own file, are
 * `follow-voice-cases.ts`.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeFollowVoice } from './follow-voice-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeFollowVoice(CHROME, 'pages');
