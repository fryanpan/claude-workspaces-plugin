/**
 * Margin notes stay beside their lines while the reader scrolls at 1180x820, and the numbers pair with their cards at 430.
 * The cases, and why they are in two files, are `footnote-margin-cases.ts`.
 */
import { chromeForSuite } from '../../../scripts/browser-tests.ts';
import { describeFootnoteMargin } from './footnote-margin-cases.ts';

/** The browser these cases may launch, or null to skip them.
 *  The gate, and why it defaults off, is `scripts/browser-tests.ts`. */
const CHROME = chromeForSuite();

describeFootnoteMargin(CHROME, ['1180x820', '430']);
