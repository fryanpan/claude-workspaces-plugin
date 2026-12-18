---
name: building-a-mock
description: Use when writing or revising an HTML mock or prototype for UX feedback on a claude-workspaces board, including a new round on an existing mock or a mock of a change to an existing screen.
---

# Building a mock

A mock exists so a person can act on it and comment on it. Each step leaves a proof.

**First:** call `read_project_conventions(<any path in the repo>)`. A `## Workflow: building-a-mock` section there adds steps; do them where it says.

## Steps

1. **Start from the real surface.** For a change to an existing screen, copy its served markup and its own stylesheets, then change the copy. Inline the CSS in a `<style>` block: the hashed `/app/` files are renamed on each deploy, and a link to one then returns 404 and the mock shows unstyled. Keep the source file outside the session scratchpad, which gets cleaned. Later rounds edit the file the mock serves from. *Check (manual):* every stylesheet is the app's own, inlined, and the file sits in a durable directory.
2. **Make every state reachable by acting on the page.** *Check (manual):* reach each state the task names in the rendered page by tapping or typing (a CDP click, headless). Captioned scenes fail.
3. **Serve it, and render it as the reader sees it.** `attach_mockup` on the first round only; later, a reload shows your edit. If you lead a board from another machine, call it again with the same `docId` after each edit: the server holds a copy of the page, not your file. Then run:

   ```bash
   node <this skill's base directory>/check-mock-render.mjs --url <mock URL> --out <dir>
   ```

   `<mock URL>` is the path `attach_mockup` returned, on the board's local address (such as `http://127.0.0.1:8787`); a public hostname gives a sign-in page. It renders 1900x1200, 1180x820 and 430x932 in throwaway headless Chrome, and exits 1 when the widget is missing or hidden, the page scrolls sideways at 430, or a stylesheet or script the mock loads from its own origin returns 4xx (it names the URL and status). Get exit 0, then look at the screenshots. Needs Node 22+ and Chrome (`--chrome <path>`).
4. **Run a UX walk in a subagent**, using the `ux-review` skill as `qa-delegate` describes (team-lead-fleet). Give it the URL, persona and states. A severe finding goes back to step 2.
5. **Hand off.** **REQUIRED SUB-SKILL:** `claude-workspaces:handing-off-for-review`. Answer on the reader's existing thread on the mock and revise your existing item ("Keep one place to work together" in `claude-workspaces:working-in-a-workspace`). Widget details: `claude-workspaces:embedding-widget`.

## A prototype several people use at once

When people should use one prototype together (shared data, each with their own view, following each other), build it as an app with `attach_app` and load `/widget/app-state.js` ("Shared state and following in an attached app" in `claude-workspaces:embedding-widget`). A mock served by `attach_mockup` gets no shared state.

## Land tweaks while a person reviews

While a person reviews the mock, one agent answers each comment at once and lands the tweak within about a minute ("Land tweaks within a minute while a person reviews" in `claude-workspaces:working-in-a-workspace`).

- Reply on the thread, then edit the file the mock serves from.
- Give slower work to background agents, including steps 3 and 4, which run after the tweak lands.
- If the page runs from a branch, make the tweak in a throwaway worktree off the top of the stack. Port it back into the right branch when the review ends.
- Load the served mock after each tweak. If live reload does not show the change, treat that as a bug: fix it or report it.

## Keep the reader's place when a round lands

When you save the file, an open page swaps in the new round without reloading. The frame's query, hash and scroll stay as they were. Your scripts run again from the start, so a reader on an inner screen goes back to the first one unless the mock saves and restores its state:

```html
<script>
  let tab = 'overview';
  // Before the swap: put on e.detail.state what the next round needs.
  addEventListener('cw-round-leaving', (e) => { e.detail.state = { tab }; });
  // In the new round: window.cwRoundState is that value (undefined on a first load).
  document.addEventListener('DOMContentLoaded', () => show(window.cwRoundState?.tab ?? 'overview'));
</script>
```

- The board calls each `DOMContentLoaded` and `load` listener the new round's inline scripts add, and an `onload` they set, once after the swap, because the page does not reload and the browser does not fire those events again. Scripts loaded by `src` and `type="module"` scripts run later, so this call misses them. In those scripts, read `window.cwRoundState` or listen for `cw-round-arrived`.
- `cw-round-arrived` fires on `window` after the swap. Its `e.detail.state` holds the same value. Add that listener with `{ once: true }`, or an earlier round's code runs again on the new page.
- If more than one round added a `cw-round-leaving` listener, the listener added last sets the value that is kept.

## Done criteria this workflow adds to the task

| Criterion | Proof |
| --- | --- |
| Uses the surface's own stylesheets, inlined | Where each was copied from |
| Every named state reachable by acting | Each state and its action |
| Render check exits 0 | Its JSON line and screenshots |
| UX walk found nothing severe | The subagent's report |
| Handed off | The review item |

## Red flags

| Thought | Reality |
| --- | --- |
| "Linking `/app/board-<hash>.css` keeps the mock in sync" | The next deploy renames it and the mock goes unstyled. Inline it. |
| "No time for the render check" | It takes 30 seconds; a mock with no widget costs a round. |
| "A local screenshot, `observe_url` or a curl 200 proves it" | Only the served route has the widget; `observe_url` is an event stream; a 200 is the host page, not the mock. |
| "I'll do the UX pass myself" | A builder can't sign off their own work. |
| "I'll hold this tweak for the next round" | The person is reading now. Land it within a minute. |
