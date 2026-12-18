/**
 * Loaded by every `bun test` run (through suite.preload.ts). The project
 * machine list is private and lives in the Mac's Application Support folder
 * (`infra/project-machine/machine-list.ts`). Every test gets the committed
 * example instead, so no run reads, prints or depends on the real one.
 */
import { readFileSync } from 'node:fs';
import { EXAMPLE_FILE, LIST_ENV } from '../../../infra/project-machine/machine-list.ts';

process.env[LIST_ENV] = readFileSync(EXAMPLE_FILE, 'utf8');
