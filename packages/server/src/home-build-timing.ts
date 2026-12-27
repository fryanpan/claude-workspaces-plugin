/**
 * Which part of building Home (`GET /`) took the time.
 *
 * The `[timing]` line has one total, so a slow Home could not be traced to the
 * review queue, the messages, the board list or the HTML. `serveLanding`
 * (`routes/shell-static.ts`) marks the end of each part here under the
 * reader's `Request`, and the front door (`routes/hono-app.ts`) reads them back
 * for that one line, as `app-upstream-timing.ts` does for a proxied app. The
 * numbers go to the log and nowhere else: never a header, never a body.
 *
 * `before` is what ran ahead of the build (admission, the session check). What
 * the parts leave of the total ran after it, mostly compressing the page.
 */
interface Build {
  startedAt: number;
  last: number;
  parts: { name: string; ms: number }[];
}

const builds = new WeakMap<Request, Build>();

/** Start timing `req`'s build. Call the result as each part ends, with the
 *  part's name. */
export function timeHomeBuild(req: Request): (part: string) => void {
  const now = performance.now();
  const build: Build = { startedAt: now, last: now, parts: [] };
  builds.set(req, build);
  return (name) => {
    const at = performance.now();
    build.parts.push({ name, ms: at - build.last });
    build.last = at;
  };
}

/** What the `[timing]` line adds for `req`, which arrived at `arrivedAt`:
 *  ` before=5ms queue=900ms …`, or nothing for any page but Home. */
export function homeBuildSuffix(req: Request, arrivedAt: number): string {
  const build = builds.get(req);
  if (!build) return '';
  const all = [{ name: 'before', ms: build.startedAt - arrivedAt }, ...build.parts];
  return all.map((p) => ` ${p.name}=${Math.round(p.ms)}ms`).join('');
}
