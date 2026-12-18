/**
 * The names on the meeting's calendar invite, offered at the top of the
 * speaker menu. Tapping one names the tapped voice for the whole meeting.
 *
 * The calendar answers later than the voices do, and rows must not move under
 * a finger. So the menu waits a moment for both; when the calendar is slower
 * than that, this section holds its full height from the first paint and
 * fills in place, and keeps that height when no names come. With no calendar
 * connected the server says so beside the meeting, and there is no section.
 */
import { api } from './doc-path.ts';

export interface InvitedGroup {
  title: string;
  names: string[];
}

/** How long the menu holds its first paint for the calendar's answer. */
export const INVITED_GRACE_MS = 300;

/** Empty for every refusal: a reader who may not see the names is shown the
 *  menu as it is without a calendar. */
export async function loadInvited(
  docId: string,
  meetingId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<InvitedGroup[]> {
  const res = await fetchImpl(
    api(`docs/${encodeURIComponent(docId)}/meetings/${encodeURIComponent(meetingId)}/attendees`),
  );
  if (!res.ok) return [];
  const body = (await res.json()) as { groups?: unknown };
  if (!Array.isArray(body.groups)) return [];
  return body.groups.flatMap((raw: { title?: unknown; names?: unknown } | null) => {
    const names = Array.isArray(raw?.names)
      ? raw.names.filter((n): n is string => typeof n === 'string' && n !== '')
      : [];
    return names.length > 0
      ? [{ title: typeof raw?.title === 'string' ? raw.title : '', names }]
      : [];
  });
}

export interface InvitedSection {
  el: HTMLElement;
  /** Take up the section's room before the names are here. */
  reserve(): void;
  show(groups: readonly InvitedGroup[]): void;
  /** What the voice the names are for is called now. */
  naming(shown: string): void;
}

export function createInvitedSection(
  pick: (name: string, button: HTMLButtonElement) => void,
): InvitedSection {
  const el = document.createElement('div');
  el.className = 'speaker-menu-invited';
  el.hidden = true;
  const head = document.createElement('div');
  head.className = 'speaker-menu-invited-head';
  const body = document.createElement('div');
  body.className = 'speaker-menu-invited-names';
  el.append(head, body);
  let reserved = false;

  const note = (text: string): void => {
    const line = document.createElement('div');
    line.className = 'speaker-menu-empty';
    line.textContent = text;
    body.replaceChildren(line);
  };

  return {
    el,
    reserve() {
      reserved = true;
      el.hidden = false;
      el.classList.add('is-reserved');
      note('Checking the calendar…');
    },
    show(groups) {
      if (groups.length === 0) {
        if (reserved) note('No names on the calendar for this meeting.');
        return;
      }
      el.hidden = false;
      body.replaceChildren(
        ...groups.flatMap((group) => {
          const row = document.createElement('div');
          row.className = 'speaker-menu-invited-group';
          if (groups.length > 1 && group.title) {
            const title = document.createElement('div');
            title.className = 'speaker-menu-invited-title';
            title.textContent = group.title;
            row.append(title);
          }
          for (const name of group.names) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'speaker-menu-name';
            button.setAttribute('role', 'menuitem');
            button.textContent = name;
            button.addEventListener('click', () => pick(name, button));
            row.append(button);
          }
          return row;
        }),
      );
    },
    naming(shown) {
      head.textContent = `Name ${shown} from the calendar invite`;
    },
  };
}
