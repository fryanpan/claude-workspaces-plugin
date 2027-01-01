/**
 * A page with links to mocks connects to the hostname they are framed on when
 * a pointer reaches one, and leaves the time of the tap for the mock's page.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keepFrameOrigin, tapBefore } from '../../core/src/mock-tap.ts';
import { readyForMocks } from '../src/mock-ahead.ts';

const FRAMES = 'https://harborlight.frames.test';
const MOCK = '/workspaces/w-harbor/mockups/tides';

describe('a page with links to mocks', () => {
  const reach = (id: string, type: string) =>
    document.getElementById(id)?.dispatchEvent(new Event(type, { bubbles: true }));
  const connected = () =>
    [...document.head.querySelectorAll<HTMLLinkElement>('link[rel=preconnect]')].map((l) => l.href);

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = `<a id="doc" href="/workspaces/w-harbor/docs/plan"><b id="in-doc">Plan</b></a>
<a id="mock" href="${MOCK}?v=2"><b id="in-mock">Tides</b></a><a id="away" href="https://riverbend.test${MOCK}">Away</a>`;
    document.addEventListener('click', (ev) => ev.preventDefault());
    readyForMocks(document);
  });
  afterEach(() => {
    document.head.querySelector('link[rel=preconnect]')?.remove();
  });

  it('connects early to the hostname the last mock was framed on', () => {
    reach('in-mock', 'pointerover');
    expect(connected()).toEqual([]);
    keepFrameOrigin(localStorage, `${FRAMES}${MOCK}?cw-frame=1`);
    for (const id of ['in-doc', 'away']) reach(id, 'pointerover');
    expect(connected()).toEqual([]);
    reach('in-mock', 'pointerover');
    reach('in-mock', 'pointerdown');
    expect(connected()).toEqual([`${FRAMES}/`]);
  });

  it("leaves the tap for that mock's page alone, and only once", () => {
    const opened = (pathname: string, after: number) =>
      tapBefore({
        localStorage,
        location: { pathname } as Location,
        performance: { timeOrigin: Date.now() + after } as Performance,
      });
    reach('in-doc', 'click');
    expect(opened(MOCK, 350)).toBeNull();
    reach('in-mock', 'click');
    expect(opened('/workspaces/w-harbor/mockups/other', 350)).toBeNull();
    // Another open, long after.
    expect(opened(MOCK, 60_000)).toBeNull();
    reach('in-mock', 'click');
    expect(opened(MOCK, 350)).toBeGreaterThan(300);
    expect(opened(MOCK, 350)).toBeNull();
  });
});
