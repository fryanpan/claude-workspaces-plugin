# Charts, maps and your own components in an `.mdx` doc

Two tags draw in a bound `.mdx` doc with no import and no build:
`<PlotChart>` for a chart and `<StreetMap>` for a street map. Both draw in
the doc page itself, not in a frame, so a reader can comment beside them and
they follow the board's theme. Write the tag on its own lines, with a blank
line before and after, through the edit tools like any other block
(`insert_blocks_after_thread`, `insert_blocks_under_heading`,
`find_and_replace`). The `.md` fallback does not draw them; the doc's file
must end in `.mdx`.

Every prop is a literal: a string in quotes, or `{…}` holding JSON (numbers,
strings, booleans, null, arrays, objects). A variable, a call or a spread is
not read, and the block shows an error box naming the prop. A tag that does
not read shows the reason in place of the drawing, so read the doc back with
`get_doc` after writing one: a `<PlotChart>` block whose spec the page refuses
carries a `chartError`.

## `<PlotChart>`

An Observable Plot chart from a spec: `data` (named row lists), `marks` (each
`{ mark, data, options, transform? }`), `options` (Plot's top-level options),
or a `preset` instead of `marks`. `title`, `subtitle` and `note` are drawn
around it.

```mdx
<PlotChart title="Riverbend school trips"
  subtitle="Trips a year"
  data={{ "rows": [{ "year": 2015, "n": 30 }, { "year": 2020, "n": 24 }, { "year": 2025, "n": 19 }] }}
  marks={[{ "mark": "lineY", "data": "rows", "options": { "x": "year", "y": "n" } }]} />
```

A spec names only what these lists allow. Any other name, for example a
mark Observable Plot has but this list does not, draws an error box in place
of the chart, and `get_doc` returns the same message as `chartError` on that
chart's block.

| A spec's | may name |
| --- | --- |
| `mark` | `areaY` `areaX` `lineY` `lineX` `barY` `barX` `dot` `ruleY` `ruleX` `text` `tip` `rectY` `rectX` `rect` `cell` `tickX` `tickY` |
| `transform` | `stackY` `stackY1` `stackY2` `stackX` `stackX1` `stackX2` `binX` `groupX` `groupY` |
| `pointer` | `pointerX` `pointerY` |
| `outputs` reducer | `count` `sum` `mean` `median` `min` `max` `first` `last` (only with `groupX`, `groupY` or `binX`) |
| `preset.type` | `stackedArea` `lines` `barsH` |
| format | `int` `pct` `usd` `comma` `schoolYear` |

A mark's options may not set `href` or `target`.

## `<StreetMap>`

A street map with markers, popups, radius rings around each marker, small
points coloured by category, and a legend under the map.

```mdx
<StreetMap title="Reports near each Harborlight hall"
  subtitle="Within 300 ft"
  rings={[150, 300]}
  markers={[{ "lat": 37.7701, "lng": -122.4202, "label": "Harborlight hall", "popup": "Harborlight hall: 12 reports" }]}
  points={[{ "lat": 37.7705, "lng": -122.4199, "category": "Noise" }, { "lat": 37.7698, "lng": -122.4210, "category": "Litter" }]}
  categories={{ "Noise": "#4269d0", "Litter": "#efb118" }}
  note="Synthetic example." />
```

| Prop | What it is |
| --- | --- |
| `markers` | `[{ lat, lng, label?, popup?, category? }]`, up to 2,000. Each is a dot with a popup (its `popup`, else its `label`). |
| `rings` | Circles drawn around every marker: feet as numbers (`[150, 300]`), or `{ feet \| meters, color?, label? }`. Up to 6. |
| `points` | `[{ lat, lng, category?, popup? }]`, up to 50,000, drawn on one canvas. |
| `categories` | `{ "Name": "#hex" }` or `[{ name, color }]`: the legend's order and colours. A category with no colour takes the next one from the palette PlotChart uses. |
| `src` | A `.json` file beside the doc (`"data/reports.json"`) holding any of `markers`, `points`, `rings`, `categories`. A prop on the tag wins over the file. |
| `center`, `zoom` | `[lat, lng]` and 1–20. Leave both out and the map fits its data and rings. |
| `height` | Pixels, 160–1,200; 480 by default. |
| `legend` | `{false}` hides the legend. |
| `basemap` | `"google"` (the default: Google's roadmap; see below), `"osm"` (OpenStreetMap), or `"carto-light"` (CARTO Positron, paler, so coloured points stand out). Write it as a quoted string. |
| `title`, `subtitle`, `note` | Words drawn around the map. |

`lng` may be written `lon` or `longitude`, and `lat` may be `latitude`.

**Large data goes in a file.** A few hundred rows inline is fine; thousands
make the tag hard for a person to read and edit. Put them in a JSON file next
to the doc and name it in `src`. The server serves that one named file and
nothing else beside the doc, and only when git lists it (committed, or new
and not ignored), so a gitignored file is refused. The path must stay inside
the doc's folder: no `..`, no leading `/`.

**Tiles come only from the listed basemaps.** A doc names a basemap by key,
never by URL, and the map loads tiles from that provider's origins alone.
The list and each provider's terms are in
`packages/core/src/map-basemaps.ts` in the claude-workspaces repo.

**A map draws on Google Maps when the server holds a key.** The server reads
a Maps JavaScript API browser key at boot, from `CW_GOOGLE_MAPS_KEY` or the
file `infra/gcp-maps` writes, and hands it only
to a doc with a `<StreetMap>` on Google: one that names no `basemap`, or
names `basemap="google"` as a quoted string. Never put a key in a doc. On a
server with no key, a map that names no basemap draws on OpenStreetMap; one
that names `"google"` does too, and a line under it says so. That line also
appears if Google refuses the key or its script does not load. Markers,
rings, points, popups and the legend are the same on every basemap. Google
bills each map load; write `basemap="osm"` for a map that does not need
Google's.

## A component that edits its own tag

A component you write (`place_component` puts one in a doc) is a module whose
default export is `mount(el, props, state, source)`. `source` reads and writes
the tag's own text in the `.mdx` file, so a person can edit a story's words
where they are drawn. Only the tag's outermost component is handed it. It is
`undefined` for a component nested in another and on a site outside the board,
so check for it.

```ts
export default function mount(el, props, state, source) {
  const box = document.createElement('textarea');
  const show = (on) => {
    source.setEditing(on);
    box.hidden = !on;
  };
  if (source?.canWrite) {
    const words = source.text();
    const at = words.indexOf('>') + 1;
    const range = source.range(at, words.lastIndexOf('</'));
    box.value = range.text();
    box.oninput = () => {
      const out = source.edit([{ from: range.from, to: range.to, insert: box.value }], { typing: true });
      if (!out.ok) box.title = out.error;
    };
    // Without this, the next key typed here would undo what others wrote.
    source.on((_text, by) => {
      if (by === 'elsewhere') box.value = range.text();
    });
    source.onEdit(show);
  }
  box.hidden = true;
  el.append(...props.children, box);
}
```

| Member | What it does |
| --- | --- |
| `canWrite` | False on a read-only page and once the block is gone. It can change, so read it each time. |
| `text()` | The tag's exact source. |
| `on(fn)` | Calls `fn(text, by, changes)` after each change. `by` is `'here'` for a change made through this component on this page, else `'elsewhere'`. `changes` is `[{ from, to, insert }]`, with offsets into the text before the change. Returns the unsubscribe. |
| `range(from, to)` | A span that keeps its place as others type and as the file changes. Text inserted at either end is inside it. Its `gone` is true once its place in the doc is gone or no longer certain; it is then empty, so do not write to it. |
| `edit(changes, opts?)` | Applies `[{ from, to, insert }]`, all offsets into the current `text()`, as one undo step. For a call at each key pass `{ typing: true }`: keys less than half a second apart then undo together. Returns `{ ok: true }`, or `{ ok: false, error }` with nothing changed. |
| `undo()`, `redo()` | Only this page's changes made through this component, less any whose place is gone. |
| `onEdit(fn)` | The block's Edit button calls `fn(true)`, and Done calls `fn(false)`, in place of opening the source. |
| `setEditing(on, resume?)` | While on, no rebuild replaces the component, and the button reads Done. When it goes off, the newest build mounts, and finds `resume` in `source.resume`. |
| `richText(host, range, opts?)` | Puts the doc's editor on `range` inside `host`: the same markdown, shortcuts and formatting menu, live with other pages. It writes only what changed and escapes what is typed: `&lt;` typed as characters is stored as `&amp;lt;` and shows as typed on the board and on an HTML page. A quote block is refused, because the build refuses a bare `>`. `{ inComment: true }` is for one item of a numbered list inside `{/* … */}`. `{ menuIn: element }` puts the formatting menu in an element of yours, as below. Returns `{ focus(), destroy() }`. Absent where there is no doc editor, so check for it. |
| `saved()` | False while a change may not have reached the server. |

Every `edit` changes the doc, and so the file. Each one rebuilds the component,
so call `setEditing(true)` before the first and `setEditing(false)` when the
person is done. Save as the person types: a write from the cleanup is refused
when the block was deleted. `edit` escapes nothing: text you insert must be valid MDX. `richText` escapes for you.

`richText` shows its formatting menu fixed above the text being typed in, over
whatever is there. To give it a place of its own, make an element, put it in
your component and pass it as `menuIn`:

```ts
const menu = document.createElement('div');
el.append(menu, host);
source.richText(host, range, { menuIn: menu });
```

The menu is then laid out in that element, as wide as the element, and wraps
onto more rows when it is narrow. It shows while the text has focus. Hidden, it
keeps its room, so nothing moves as focus comes and goes. Editors that name the
same element share one place in it. `destroy()` takes the menu out.

A change to the `.mdx` file on disk (a `git pull`, another editor) ends an
edit only where the board cannot be certain of its place. With the change above
the tag, below it, in another step or in another attribute, the tag keeps its
drawing, an open editor stays on its words, `source.on` hears the change as
`'elsewhere'`, and this page's undo does not take it back.

The board goes by words, never by an `id` or by position. Make a range on the
words of one passage (a blank line ends it), one list item or table row, one
attribute's value or one quoted string in an expression, or on everything
between an element's two tags. A range that takes in the tags themselves, or
more than one passage, can grow over a new neighbour. In these cases the edit
ends:

- The passage being edited changed in the file, was taken out, or changed
  places with others. The component stays and the range's `gone` is true. `gone`
  can be true while the words are still in the tag, when the board could not
  tell that they are the same ones, as when a table row or a line right above
  them is new: read `text()` and make a new range to go on.
  An open `richText` editor keeps its words on show, stops taking input and says
  under them that they are not saved.
- The tag was taken out of the file, or changed with no passage, attribute or
  string of words left that is in it once before and once after. A tag that holds
  a single passage is a new one when that passage changes. The component's
  cleanup runs, `canWrite` is false, and `edit` returns `this component is no
  longer in the doc`. If the tag is still in the file, a new drawing of it mounts.

What somebody typed at the same moment, or offline, in words the file took out
is lost, and the file's text stands. The same holds for a deletion right beside
words the file changed, when it would leave half a tag or run those words into
others. `undo()` drops a step that would put words back where somebody else has
since put some in or taken some out, or that would run their words into others,
and undoes the one before it.

`find_and_replace` and `rewrite_thread_region` with `suggest: true` are refused
inside a component with `inside-component`. A pending suggestion would leave
the old and new words in the source together. Make the plain edit, or propose
the change in a comment.
