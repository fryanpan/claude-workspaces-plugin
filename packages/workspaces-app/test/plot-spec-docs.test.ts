import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PLOT_FORMATS,
  PLOT_MARKS,
  PLOT_POINTERS,
  PLOT_PRESETS,
  PLOT_REDUCERS,
  PLOT_TRANSFORMS,
} from '@claude-workspaces/core/plot-spec';
import { describe, expect, it } from 'vitest';

/**
 * The plugin's doc-components skill tells an agent which names a
 * `<PlotChart>` spec may use. An agent cannot see `plot-spec.mjs`, so a list
 * there that falls behind the allowlists sends it to write charts that draw
 * an error box. This parses the skill's table and compares each row with the
 * allowlist the renderer checks against.
 */

const SKILL = readFileSync(
  join(import.meta.dirname, '../../plugin/skills/editing-review-docs/doc-components.md'),
  'utf8',
);

/** The backticked names in the table row whose first cell is `label`. */
function rowNames(label: string): string[] {
  const row = SKILL.split('\n').find((line) => line.startsWith(`| ${label} |`));
  if (!row) throw new Error(`doc-components.md has no row for ${label}`);
  const cell = row.split('|')[2] ?? '';
  // A parenthesis is a note about the names, not one of them.
  return [...cell.replace(/\(.*\)/, '').matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '').sort();
}

describe('the doc-components skill lists what a PlotChart spec may name', () => {
  it.each([
    ['`mark`', PLOT_MARKS],
    ['`transform`', PLOT_TRANSFORMS],
    ['`pointer`', PLOT_POINTERS],
    ['`outputs` reducer', PLOT_REDUCERS],
    ['`preset.type`', PLOT_PRESETS],
    ['format', PLOT_FORMATS],
  ])('%s', (label, allowed) => {
    expect(rowNames(label)).toEqual([...allowed].sort());
  });
});
