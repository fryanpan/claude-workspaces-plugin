/**
 * Whether the board holds the review banner's place while the queue is on its
 * way.
 *
 * The banner sits above the rows, and the queue's answer arrives after they
 * are drawn. Drawn only then, it pushed every row down by 64px (90px on a
 * phone) a beat after the board looked ready, and a click aimed at a row
 * landed on the button that had moved under it: a meeting started instead of
 * a goal opening. So the banner's room is kept from the first paint whenever
 * it is likely to be needed: this browser's last answer for this board, and
 * on a first visit, yes.
 */
export interface BannerPlace {
  /** Keep the room: the queue has not answered, and it had something last time. */
  held(answered: boolean): boolean;
  /** What the answered queue said, for the next visit. */
  remember(answered: boolean, waiting: boolean): void;
}

export function createBannerPlace(
  workspaceId: string,
  storage: () => Pick<Storage, 'getItem' | 'setItem'>,
): BannerPlace {
  const key = `cw-board-review-waiting:${workspaceId}`;
  // Read once: the answer that replaces it is for the next visit. Storage a
  // browser blocks throws, and reads as a first visit.
  let last: string | null = null;
  try {
    last = storage().getItem(key);
  } catch {}
  return {
    held: (answered) => !answered && last !== 'no',
    remember: (answered, waiting) => {
      const now = waiting ? 'yes' : 'no';
      if (!answered || now === last) return;
      last = now;
      try {
        storage().setItem(key, now);
      } catch {}
    },
  };
}
