/**
 * The broker's owner page (`/broker`): one switch per verb that writes the
 * verb's whole policy, a board list per verb, the Google sign-in button, and
 * a change made elsewhere redrawing the open page.
 *
 * All fixtures are synthetic.
 */
import { describe, expect, it, vi } from 'vitest';
import { type BrokerStatus, mountBrokerPage } from '../src/settings/broker-page.ts';

const VERBS = [
  'gmail.search_threads',
  'gmail.get_thread',
  'gmail.create_draft',
  'gmail.send_message',
  'calendar.list_events',
  'calendar.create_event',
];

const STATUS: BrokerStatus = {
  clientSet: true,
  connected: false,
  verbs: VERBS,
  policies: {
    'gmail.send_message': {
      policy: { enabled: true, perHour: 3, recipients: ['@harborlight.example'], boards: ['hb'] },
    },
  },
  tampered: [],
  boards: [
    { id: 'hb', name: 'Harborlight' },
    { id: 'rb', name: 'Riverbend' },
  ],
};

function mount(reads: Array<BrokerStatus | null>, search = '') {
  document.body.innerHTML = '<div id="settings-root"></div>';
  const root = document.getElementById('settings-root') as HTMLElement;
  let i = 0;
  const send = vi.fn(async (_path: string, _method: string, _body: unknown) => ({
    ok: true,
    status: 200,
    data: { url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s' } as Record<
      string,
      unknown
    >,
  }));
  const go = vi.fn();
  const replaceState = vi.fn();
  const page = mountBrokerPage(root, {
    document,
    location: { search },
    history: { replaceState },
    go,
    api: { read: async () => reads[Math.min(i++, reads.length - 1)] ?? null, send },
  });
  return { page, send, go, replaceState };
}

const row = (verb: string) =>
  document.querySelector(`.broker-verb[data-verb="${verb}"]`) as HTMLElement;
const sw = (verb: string) => row(verb).querySelector('input[role="switch"]') as HTMLInputElement;

describe('the broker page', () => {
  it('draws one switch per verb, on only where the policy is on', async () => {
    const { page } = mount([STATUS]);
    await page.render();
    expect(document.querySelectorAll('input[role="switch"]').length).toBe(VERBS.length);
    expect(sw('gmail.send_message').checked).toBe(true);
    expect(sw('gmail.get_thread').checked).toBe(false);
    expect(row('gmail.send_message').querySelector('summary')?.textContent).toBe(
      'Boards: Harborlight',
    );
  });

  it('turning a switch writes the whole policy, keeping what the page does not show', async () => {
    const { page, send } = mount([STATUS]);
    await page.render();
    sw('gmail.send_message').click();
    await page.settled();
    expect(send).toHaveBeenCalledWith('/broker/policies/gmail.send_message', 'PUT', {
      enabled: false,
      perHour: 3,
      recipients: ['@harborlight.example'],
      boards: ['hb'],
    });
  });

  it('a verb never set starts from a policy the server accepts', async () => {
    const { page, send } = mount([STATUS]);
    await page.render();
    sw('calendar.list_events').click();
    await page.settled();
    expect(send).toHaveBeenCalledWith('/broker/policies/calendar.list_events', 'PUT', {
      enabled: true,
      perHour: 60,
      maxResults: 25,
      maxDays: 31,
      calendars: ['primary'],
    });
  });

  it('ticking a board adds it to that verb only', async () => {
    const { page, send } = mount([STATUS]);
    await page.render();
    const box = row('gmail.send_message').querySelector('input[value="rb"]') as HTMLInputElement;
    box.click();
    await page.settled();
    expect(send).toHaveBeenCalledWith(
      '/broker/policies/gmail.send_message',
      'PUT',
      expect.objectContaining({ boards: ['hb', 'rb'] }),
    );
  });

  it('two boards ticked before the first write lands are both sent', async () => {
    const { page, send } = mount([STATUS]);
    await page.render();
    const verb = row('gmail.get_thread');
    (verb.querySelector('input[value="hb"]') as HTMLInputElement).click();
    (verb.querySelector('input[value="rb"]') as HTMLInputElement).click();
    await page.settled();
    const puts = send.mock.calls.filter((c) => c[0] === '/broker/policies/gmail.get_thread');
    expect(puts.map((c) => (c[2] as { boards: string[] }).boards)).toEqual([['hb'], ['hb', 'rb']]);
  });

  it('unticking the last board drops the list, so the verb serves this machine again', async () => {
    const { page, send } = mount([STATUS]);
    await page.render();
    (row('gmail.send_message').querySelector('input[value="hb"]') as HTMLInputElement).click();
    await page.settled();
    const body = send.mock.calls.find((c) => c[0] === '/broker/policies/gmail.send_message')?.[2];
    expect(body).toEqual({ enabled: true, perHour: 3, recipients: ['@harborlight.example'] });
  });

  it('a retired board the policy still names has a box, so it can be taken off', async () => {
    const withRetired = {
      ...STATUS,
      policies: {
        'gmail.get_thread': { policy: { enabled: true, perHour: 60, boards: ['hb', 'gone'] } },
      },
    };
    const { page, send } = mount([withRetired]);
    await page.render();
    const box = row('gmail.get_thread').querySelector('input[value="gone"]') as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.parentElement?.textContent).toBe('A retired board');
    box.click();
    await page.settled();
    expect(send).toHaveBeenCalledWith(
      '/broker/policies/gmail.get_thread',
      'PUT',
      expect.objectContaining({ boards: ['hb'] }),
    );
  });

  it('a verb whose stored policy failed its signature has every control disabled', async () => {
    const { page } = mount([{ ...STATUS, tampered: ['gmail.send_message'] }]);
    await page.render();
    const controls = row('gmail.send_message').querySelectorAll('input');
    expect(controls.length).toBe(3);
    for (const c of controls) expect(c.disabled).toBe(true);
  });

  it('keeps keyboard focus on the same control across a live redraw', async () => {
    const { page } = mount([STATUS, STATUS]);
    await page.render();
    sw('gmail.get_thread').focus();
    await page.changed();
    expect(document.activeElement).toBe(sw('gmail.get_thread'));
  });

  it('Sign in with Google asks the server for the consent URL and goes there', async () => {
    const { page, send, go } = mount([STATUS]);
    await page.render();
    (document.getElementById('broker-signin') as HTMLButtonElement).click();
    await page.settled();
    expect(send).toHaveBeenCalledWith('/broker/google/start', 'POST', {});
    expect(go).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?state=s');
  });

  it('cannot sign in before the client is set', async () => {
    const { page } = mount([{ ...STATUS, clientSet: false }]);
    await page.render();
    expect((document.getElementById('broker-signin') as HTMLButtonElement).disabled).toBe(true);
  });

  it('reports the sign-in result once and drops it from the address', async () => {
    const { page, replaceState } = mount([{ ...STATUS, connected: true }], '?google=connected');
    await page.render();
    expect(document.getElementById('settings-toast')?.textContent).toContain('Signed in to Google');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/broker');
    expect(document.getElementById('broker-signin')?.textContent).toBe('Sign in again');
  });

  it('redraws when a change made elsewhere arrives', async () => {
    const turnedOn = {
      ...STATUS,
      policies: {
        ...STATUS.policies,
        'gmail.get_thread': { policy: { enabled: true, perHour: 60 } },
      },
    };
    const { page } = mount([STATUS, turnedOn]);
    await page.render();
    expect(sw('gmail.get_thread').checked).toBe(false);
    await page.changed();
    expect(sw('gmail.get_thread').checked).toBe(true);
  });
});
