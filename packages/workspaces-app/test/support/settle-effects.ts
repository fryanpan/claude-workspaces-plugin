import { type ComponentType, h, options, render } from 'preact';
import { useEffect } from 'preact/hooks';

/**
 * Run every effect preact still has queued, now.
 *
 * Preact queues a component's effects until after the next frame, and only
 * schedules that frame when the queue goes from empty to one. The queue
 * belongs to the package, so it outlives a test file that shares its worker:
 * a file that ends with an effect queued and its timers stopped would leave a
 * queue that never drains, and no effect in a later file would ever run.
 *
 * An effect that throws here belongs to a page that is being thrown away.
 */
export function settleEffects(): void {
  const frame = options.requestAnimationFrame;
  let drain: () => void = () => {};
  options.requestAnimationFrame = (flush) => {
    drain = flush;
  };
  try {
    render(h(Probe, null), document.createElement('div'));
  } finally {
    options.requestAnimationFrame = frame;
  }
  // A throw consumes the effect that threw and leaves the rest queued.
  for (let drained = false; !drained; ) {
    try {
      drain();
      drained = true;
    } catch {}
  }
}

/** Queues one effect, so preact asks for a frame whatever state the queue was in. */
const Probe: ComponentType = () => {
  useEffect(() => {});
  return null;
};
