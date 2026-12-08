/**
 * Why a `<PlotChart>` block in an `.mdx` doc draws an error box instead of a
 * chart, worked out on the server so `get_doc` can say so. An agent reads a
 * chart as a code block; without this a refused spec reads exactly like one
 * that draws.
 *
 * The checks are the page's, in the page's order (`workspaces-app/src/
 * mdx-preview.ts` and `mdx-plot-chart.ts`): the opening tag must close, the
 * spec props must be literals, and the spec must pass `expandPreset` and
 * `checkPlotSpec` from core `plot-spec.mjs`. Both are pure: no Plot function
 * is called and nothing in the doc is evaluated.
 */
import {
  type PlotSpec,
  PlotSpecError,
  checkPlotSpec,
  expandPreset,
} from '@claude-workspaces/core/plot-spec';
import { UNREADABLE, readOpenTag } from '@claude-workspaces/core/tag-props';

const SPEC_PROPS = ['data', 'options', 'marks', 'preset'] as const;

/** The message the page shows in place of this block's chart, or null when
 *  the block is not a `<PlotChart>` or its spec draws. A tag in
 *  `componentTags` (`componentInputs` over the doc's blocks: it uses an
 *  imported name) is drawn as a component, not a chart, so it is not judged. */
export function plotChartError(
  source: string,
  componentTags: ReadonlySet<string> = new Set(),
): string | null {
  if (componentTags.has(source)) return null;
  const text = source.trim();
  if (!text.startsWith('<')) return null;
  const tag = readOpenTag(text);
  if (tag.name !== 'PlotChart') return null;
  if (tag.end < 0) return '<PlotChart> is not closed: a quote, a brace or the > is missing';
  const unreadable = SPEC_PROPS.filter((k) => tag.props.get(k) === UNREADABLE);
  if (unreadable.length > 0) return `Not a literal, so not drawn: ${unreadable.join(', ')}`;
  const spec = {
    data: tag.props.get('data'),
    options: tag.props.get('options'),
    marks: tag.props.get('marks'),
    preset: tag.props.get('preset'),
  } as PlotSpec;
  try {
    checkPlotSpec(expandPreset(spec));
    return null;
  } catch (err) {
    if (err instanceof PlotSpecError) return err.message;
    return `Plot could not draw this chart: ${err instanceof Error ? err.message : String(err)}`;
  }
}
