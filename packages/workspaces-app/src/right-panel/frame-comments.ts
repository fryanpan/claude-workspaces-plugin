/**
 * The Comments tab on a mock's or an app's page. The comments there are drawn
 * by the widget inside the sandboxed frame, so this tab points at them rather
 * than holding them: choosing it closes the panel and opens the widget's
 * comment view, and the sparkle brings the chat back and closes that view.
 * The two never share the right edge. Moving those comments into this panel
 * is a later task on the board.
 *
 * `bar` is the host bar's Comments button (`mockup-frame.ts`); the widget's
 * host script toggles the frame's view on its click and reflects the view's
 * state in its `aria-pressed` (`widget/src/mock-host.ts`).
 */
import { COMMENTS_ICON, type RightPanel } from './right-panel.ts';

export function frameCommentsTab(panel: RightPanel, bar: HTMLElement): () => void {
  const doc = bar.ownerDocument;
  const pressed = (): boolean => bar.getAttribute('aria-pressed') === 'true';
  panel.add({
    id: 'comments',
    label: 'Comments',
    icon: COMMENTS_ICON,
    body: doc.createElement('div'),
    rank: 1,
    choose: () => {
      panel.close.click();
      if (!pressed()) bar.click();
    },
  });
  // The frame's view opened from the bar while the panel was open.
  const seen = new MutationObserver(() => {
    if (pressed() && panel.open()) panel.close.click();
  });
  seen.observe(bar, { attributes: true, attributeFilter: ['aria-pressed'] });
  // The chat came forward while the frame's view was open: close the view
  // once, on the change, so a reply still in flight is not toggled twice.
  let chat = panel.showing('chat');
  const off = panel.onChange(() => {
    const now = panel.showing('chat');
    if (now && !chat && pressed()) bar.click();
    chat = now;
  });
  return () => {
    seen.disconnect();
    off();
  };
}
