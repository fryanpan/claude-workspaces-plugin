/**
 * Two more tries of the offline save race: each reload lands inside the copy's
 * save window, and the words survive it and reach the file exactly once.
 * The cases, and why this is its own file, are `doc-save-race-cases.ts`.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeDocSaveRace } from './doc-save-race-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeDocSaveRace(CHROME, 'more');
