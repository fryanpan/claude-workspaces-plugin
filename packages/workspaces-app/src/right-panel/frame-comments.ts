/**
 * The Comments tab on a mock's or an app's page. The comments there are drawn
 * by the widget inside the sandboxed frame, so this tab points at them rather
 * than holding them: choosing it closes the panel and opens the widget's
 * comment view, and the sparkle brings the chat back and closes that view.
 * The two never share the right edge. Moving those comments into this panel
 * is a later task on the board.
 *
 * Voice is the main flow, so neither swap stops listening: the chat makes way
 * the way it does for a full-screen page, carrying on in the voice bar, and a
 * sparkle tap while that bar shows reopens the chat rather than ending voice.
 *
 * `bar` is the host bar's Comments button (`mockup-frame.ts`); the widget's
 * host script toggles the frame's view on its click and reflects the view's
 * state in its `aria-pressed` (`widget/src/mock-host.ts`).
 */
import { COMMENTS_ICON, type RightPanel } from './right-panel.ts';

export interface FrameComments {
  panel: RightPanel;
  /** The host bar's Comments button. */
  bar: HTMLElement;
  /** The chat makes way: its pane closes, listening goes on in the bar. */
  leave: () => void;
  /** The sparkle (the chat's agent button), and the voice bar it shows. */
  agent: HTMLElement;
  voiceBar: HTMLElement;
}

export function frameCommentsTab(o: FrameComments): () => void {
  const { panel, bar, leave, agent, voiceBar } = o;
  const doc = bar.ownerDocument;
  const pressed = (): boolean => bar.getAttribute('aria-pressed') === 'true';
  panel.add({
    id: 'comments',
    label: 'Comments',
    icon: COMMENTS_ICON,
    body: doc.createElement('div'),
    rank: 1,
    choose: () => {
      leave();
      if (!pressed()) bar.click();
    },
  });
  // The frame's view opened from the bar while the panel was open.
  const seen = new MutationObserver(() => {
    if (pressed() && panel.open()) leave();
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
  // The sparkle, tapped while the chat waits in the voice bar beside the
  // frame's comments, switches back: the voice bar's own tap opens the chat
  // and leaves listening on, where the sparkle's would end voice. Caught on
  // the way down, before the button's own listener.
  const root = agent.getRootNode();
  const back = (e: Event): void => {
    if (!e.composedPath().includes(agent) || !pressed() || voiceBar.hidden) return;
    e.stopImmediatePropagation();
    voiceBar.click();
  };
  root.addEventListener('click', back, true);
  return () => {
    seen.disconnect();
    off();
    root.removeEventListener('click', back, true);
  };
}
