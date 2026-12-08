/**
 * A whiteboard link tapped during a voice chat, from a doc and from Home, lands
 * on the whiteboard with the chat still in voice. The cases, and why this is
 * its own file, are `whiteboard-chat-cases.ts`.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeWhiteboardChat } from './whiteboard-chat-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeWhiteboardChat(CHROME, 'links');
