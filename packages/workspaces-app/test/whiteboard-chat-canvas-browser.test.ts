/**
 * Excalidraw keeps its keys, pointer and layout beside the chat, and at 430
 * the chat's sheet leaves with a page chosen in the nav. The cases, and why this is its own file,
 * are `whiteboard-chat-cases.ts`.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeWhiteboardChat } from './whiteboard-chat-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeWhiteboardChat(CHROME, 'canvas');
