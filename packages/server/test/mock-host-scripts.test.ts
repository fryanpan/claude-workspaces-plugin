/**
 * The scripts a mock's host page loads over the frame for its owner — the
 * coach's card and the lead chat — and never for a share visitor, whose page
 * loads only the presence room's script.
 */
import { describe, expect, it } from 'bun:test';
import { renderMockHost } from '../src/mockup-frame.ts';

describe('the mock host page', () => {
  it("loads the coach's card and the lead chat over the owner's mock, naming its board and doc, and never a visitor's", () => {
    const args = {
      workspaceId: 'w-harbor',
      docId: 'd-mock',
      html: '<html><head><title>Harborlight mock</title></head><body></body></html>',
      url: new URL('http://b.test/workspaces/w-harbor/mockups/d-mock'),
      items: [],
      coachHref: '/app/coach-0123456789abcdef.js',
      leadChatHref: '/app/lead-chat-0123456789abcdef.js',
      presenceHref: '/app/presence-0123456789abcdef.js',
    };
    const [owner, visitor] = [false, true].map((v) => renderMockHost({ ...args, visitor: v }));
    // The lead chat's tag also carries the name the tab title starts from.
    const extra = { coach: '', 'lead-chat': ' data-doc-title="Harborlight mock"' };
    for (const name of ['coach', 'lead-chat'] as const) {
      expect(owner).toContain(
        `<script type="module" src="/app/${name}-0123456789abcdef.js" data-${name}-page data-workspace-id="w-harbor" data-doc-id="d-mock"${extra[name]}></script>`,
      );
      expect(visitor).not.toContain(name);
    }
    // A visitor's page joins the presence room on its own; the owner's lead
    // chat joins it there, so the owner's page does not load this one.
    const presence =
      '<script type="module" src="/app/presence-0123456789abcdef.js" data-presence-page data-workspace-id="w-harbor" data-doc-id="d-mock"></script>';
    expect(visitor).toContain(presence);
    expect(owner).not.toContain('data-presence-page');
  });

  it("links the app's stylesheets for the comments in the panel, before its own style, and never for a visitor", () => {
    const args = {
      workspaceId: 'w-harbor',
      docId: 'd-mock',
      html: '<html><head><title>Harborlight mock</title></head><body></body></html>',
      url: new URL('http://b.test/workspaces/w-harbor/mockups/d-mock'),
      items: [],
      leadChatHref: '/app/lead-chat-0123456789abcdef.js',
      styleHrefs: ['/app/styles-0123456789abcdef.css', '/app/tokens-0123456789abcdef.css'],
    };
    const [owner, visitor] = [false, true].map((v) => renderMockHost({ ...args, visitor: v }));
    const links =
      '<link rel="stylesheet" href="/app/styles-0123456789abcdef.css">' +
      '<link rel="stylesheet" href="/app/tokens-0123456789abcdef.css">';
    expect(owner).toContain(links);
    // The host's own rules come after, so its bar keeps its look.
    expect(owner.indexOf(links)).toBeLessThan(owner.indexOf('<style>'));
    expect(visitor).not.toContain('stylesheet');
  });
});
