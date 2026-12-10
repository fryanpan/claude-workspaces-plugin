/**
 * The part of a mock a UX ask is about, on the review card — Home's
 * walkthrough and the task panel render the same element.
 *
 * The HTML is an agent's, so it never enters this page's DOM. It loads in an
 * iframe through `srcdoc` with an EMPTY `sandbox` (no scripts, no same
 * origin, no forms, no popups, no navigation of this page), and the document
 * `excerptSrcdoc` builds opens with a CSP that blocks every fetch. Core holds
 * those rules so the card and the API cannot disagree about them.
 */
import { type ReviewExcerpt, excerptHeight, excerptSrcdoc } from '@claude-workspaces/core';

export function ReviewExcerptFrame(props: { excerpt: ReviewExcerpt | undefined }) {
  const excerpt = props.excerpt;
  if (!excerpt) return null;
  return (
    <figure class="review-excerpt">
      <iframe
        class="review-excerpt-frame"
        title="The part of the mock this ask is about"
        sandbox=""
        referrerpolicy="no-referrer"
        srcdoc={excerptSrcdoc(excerpt.html)}
        style={{ height: `${excerptHeight(excerpt)}px` }}
      />
      <figcaption class="review-excerpt-cap">From the mock</figcaption>
    </figure>
  );
}
