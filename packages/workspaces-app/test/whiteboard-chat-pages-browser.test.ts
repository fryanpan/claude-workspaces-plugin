/**
 * A whiteboard shows the nav, top bar, chat and presence a doc or mock page
 * shows, and an agent's drawing and an answer arrive with no reload. The cases, and why this is its own file,
 * are `whiteboard-chat-cases.ts`.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeWhiteboardChat } from './whiteboard-chat-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeWhiteboardChat(CHROME, 'pages');
