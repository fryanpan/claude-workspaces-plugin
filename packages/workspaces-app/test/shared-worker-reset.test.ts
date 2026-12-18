/**
 * A worker goes back to how a file found it before the next file starts.
 *
 * Each case does what a careless test file does, ends the file, and asks what
 * the next one would see. It runs in the `dom` project, on the page the shared
 * files use.
 */
import { h, render } from 'preact';
import { useEffect } from 'preact/hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { beginFile, endFile, restore } from '../../../vitest.leak-check.ts';

const here = 'packages/workspaces-app/test/shared-worker-reset.test.ts';

/** What the file after this one would find. */
async function nextFile(): Promise<string[]> {
  const stuck = await endFile();
  await beginFile(here);
  return stuck;
}

afterEach(async () => {
  await beginFile(here);
});

describe('the page', () => {
  it('is new: no content, storage, cookie, address or listener from before', async () => {
    const before = document;
    const heard = vi.fn();
    document.body.innerHTML = '<p id="left">left behind</p>';
    document.documentElement.dataset.theme = 'dark';
    localStorage.setItem('k', 'v');
    sessionStorage.setItem('k', 'v');
    document.cookie = 'k=v';
    history.pushState({}, '', '/somewhere?else#here');
    window.addEventListener('resize', heard);
    document.addEventListener('click', heard);

    expect(await nextFile()).toEqual([]);

    expect(document).not.toBe(before);
    expect(document.getElementById('left')).toBeNull();
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
    expect(location.href).toBe('http://localhost:3000/');
    window.dispatchEvent(new Event('resize'));
    document.dispatchEvent(new Event('click'));
    expect(heard).not.toHaveBeenCalled();
  });

  it('still draws, listens and stores like the first one', async () => {
    await nextFile();
    const heard = vi.fn();
    const button = document.createElement('button');
    button.addEventListener('click', heard);
    document.body.append(button);
    button.click();
    localStorage.setItem('k', 'v');
    expect(heard).toHaveBeenCalledOnce();
    expect(button).toBeInstanceOf(HTMLElement);
    expect(localStorage.getItem('k')).toBe('v');
  });
});

describe('globals', () => {
  it('lose what was assigned, defined, stubbed or patched', async () => {
    const scroll = Element.prototype.scrollIntoView;
    const { parse } = JSON;
    const width = innerWidth;
    Object.assign(globalThis, { leftBehind: 1 });
    Object.defineProperty(window, 'innerWidth', { value: 12, configurable: true });
    vi.stubGlobal('fetch', () => 'stubbed');
    Element.prototype.scrollIntoView = () => {};
    JSON.parse = () => 'patched';

    expect(await nextFile()).toEqual([]);

    expect('leftBehind' in globalThis).toBe(false);
    expect(innerWidth).toBe(width);
    expect(String(fetch)).not.toContain('stubbed');
    expect(Element.prototype.scrollIntoView).toBe(scroll);
    expect(JSON.parse).toBe(parse);
  });

  it('lose environment variables and process listeners, and keep the ones from before', async () => {
    const path = process.env.PATH;
    const heard = vi.fn();
    process.env.CW_LEFT_BEHIND = '1';
    process.env.PATH = '/nowhere';
    process.on('SIGUSR2', heard);

    await nextFile();

    expect(process.env.CW_LEFT_BEHIND).toBeUndefined();
    expect(process.env.PATH).toBe(path);
    expect(process.listeners('SIGUSR2')).not.toContain(heard);
  });
});

describe('effects', () => {
  const Reader = ({ saw }: { saw: () => void }) => {
    useEffect(saw);
    return null;
  };

  it('still run in the file after one that ended with an effect queued', async () => {
    vi.useFakeTimers();
    render(h(Reader, { saw: () => {} }), document.body);

    await nextFile();

    const saw = vi.fn();
    render(h(Reader, { saw }), document.body);
    await vi.waitFor(() => expect(saw).toHaveBeenCalled());
  });
});

describe('timers', () => {
  it('stop when the file ends, and the clock is the real one again', async () => {
    const fired = vi.fn();
    setTimeout(fired, 0);
    setInterval(fired, 0);
    vi.useFakeTimers();

    await nextFile();

    expect(vi.isFakeTimers()).toBe(false);
    await new Promise((done) => setTimeout(done, 5));
    expect(fired).not.toHaveBeenCalled();
  });

  it('still run and still clear while the file is going', async () => {
    const kept = vi.fn();
    const cleared = vi.fn();
    setTimeout(kept, 0);
    clearTimeout(setTimeout(cleared, 0));
    await vi.waitFor(() => expect(kept).toHaveBeenCalled());
    expect(cleared).not.toHaveBeenCalled();
  });
});

describe('a change that cannot be undone', () => {
  it('is named, so the file that made it fails', () => {
    const target: Record<string, unknown> = { kept: 1 };
    const was = new Map(Object.entries(Object.getOwnPropertyDescriptors(target)));
    target.kept = 2;
    Object.defineProperty(target, 'stuck', { value: 1, configurable: false });
    expect(restore(target, was)).toEqual(['stuck']);
    expect(target.kept).toBe(1);
  });
});
