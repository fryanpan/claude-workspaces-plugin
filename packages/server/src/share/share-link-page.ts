/**
 * The page a share link renders when it does not open.
 *
 * ONE page for every reason a link is not live. Revoked, expired, never existed, malformed, and
 * "the board behind it is no longer a board" all render this, because four
 * pages would turn the redeem route into an oracle: anyone could walk ids and
 * learn which ones are real from the difference between the answers. The
 * operator sees the real state in `list_shares`, where the question is asked
 * by someone who already holds the record.
 *
 * It names no workspace, no board title and no owner — a visitor who reached
 * a revoked link learns only that it is not usable.
 *
 * The heading says "no longer works" rather than "has been revoked" for the
 * same reason there is only one page: three of the four cases it covers are
 * not revocations, and a visitor whose link merely lapsed should not be told
 * somebody withdrew it.
 *
 * Rendered with no bundle, no session and no doc, like `renderLinkNotFound`
 * in the auth-share routes: the caller has no credential and the page has to
 * stand on its own. Kept in its own module rather than beside that one
 * because the gate serves it before any route block runs.
 *
 * It is deliberately a single column with a `max-width` in `rem` and a
 * viewport meta, so the same markup reads at 1180x820 and at 430px without a
 * media query — there is nothing here that could reflow into two columns.
 */
import { escapeHtml } from '@claude-workspaces/core';
import { accountScript, accountSlot } from '../account-slot.ts';
import { ACCESS_LOGOUT_PATH } from '../member-home.ts';

export function renderShareLinkUnavailable(): string {
  return sharePage(
    'Link no longer works',
    'This link no longer works',
    'It may have been revoked, or it may have expired. Ask whoever shared it for a new one.',
  );
}

/**
 * The page a LIVE link renders to a signed-in address its audience does not
 * name (`share-audience.ts`). A second page is no oracle the first one
 * guards against: only a live link reaches it, and its visitor already holds
 * the link. It names the address they signed in with, so they can tell which
 * one to switch to, and never the audience itself.
 */
export function renderShareLinkOutsideAudience(email: string): string {
  return sharePage(
    'Not shared with this address',
    'This link was shared with a different address',
    `You are signed in as ${escapeHtml(email)}. Sign in with the address it was shared with, or ask whoever shared it to add yours.`,
    { chip: `<div class="me">${accountSlot()}</div>`, out: SWITCH },
  );
}

/** Back to this same link after the sign-in, which then opens it. */
const SWITCH = `<p class="out"><a href="${ACCESS_LOGOUT_PATH}" data-account-signout data-stay>Use a different account</a></p>
${accountScript()}`;

function sharePage(
  title: string,
  heading: string,
  body: string,
  account: { chip: string; out: string } = { chip: '', out: '' },
): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Workspaces</title>
<style>
:root{color-scheme:light dark;-webkit-text-size-adjust:100%}
body{font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1c1c1e;background:#fff;
margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:2rem 1.25rem}
main{max-width:26rem}
h1{font-size:1.375rem;line-height:1.25;margin:0 0 .625rem;font-weight:600}
p{color:#5b5b60;margin:0;overflow-wrap:anywhere}
.out{margin-top:.5rem}.out a{display:inline-flex;align-items:center;min-height:44px;color:inherit}
.me{position:fixed;top:12px;right:16px}
@media(prefers-color-scheme:dark){body{background:#131316;color:#ececf0}p{color:#a0a0a8}}
</style>
${account.chip}<main>
<h1>${heading}</h1>
<p>${body}</p>${account.out}
</main></html>`;
}
