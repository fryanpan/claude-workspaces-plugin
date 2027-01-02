/**
 * The account chip on a page this server writes: its place in the top bar,
 * and the script that fills it (`account-page.ts` in workspaces-app). The
 * place has its size from the first paint, so nothing in the bar moves when
 * the script arrives.
 */
import { type AssetManifest, assetHref } from '@claude-workspaces/core/asset-manifest';

export function accountSlot(): string {
  return '<cw-account style="display:block;flex:none;width:36px;height:36px"></cw-account>';
}

/** `href` is this server's own asset path. */
export function accountTag(href: string): string {
  return `<script type="module" async src="${href}"></script>`;
}

/** The tag for a page with the build's names, or with the plain ones, which
 *  always answer. */
export function accountScript(assets: AssetManifest = {}): string {
  return accountTag(assetHref(assets, 'account.js'));
}
