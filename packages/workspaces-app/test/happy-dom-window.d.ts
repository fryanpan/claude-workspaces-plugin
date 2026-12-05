// The test environment's own handle on the window (happy-dom), present only
// under the `dom` project. Optional, because a browser case has no such thing.
interface Window {
  happyDOM?: { setInnerWidth(width: number): void };
}
