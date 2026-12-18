/**
 * The daily wall report's question for a project with no Cloudflare Access
 * application: does its machine run the board's own sign-in on the address
 * people open? `machine:deploy` gives such a project `CW_SIGNIN=better-auth`
 * and nothing else stands in front of it (`settings.ts`), so the report's
 * Access checks pass on that answer and on no other. A machine that does not
 * answer, or one whose probe is older than the question, is not a yes.
 */
import type { TfOutputs } from '../cloudflare/outputs.ts';
import type { MachineFacts } from './machine-facts.ts';
import { signInHost } from './settings.ts';

const ACCESS_SETTINGS = ['CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD', 'CF_ACCESS_HOST_AUDS'] as const;

export interface OwnSignIn {
  on: boolean;
  /** For the row: where sign-in is on, or why it does not count as on. */
  why: string;
}

const no = (why: string): OwnSignIn => ({ on: false, why });

/** Whether the board's own sign-in guards `host`. `facts` is null when the machine was not read. */
export function ownSignIn(facts: MachineFacts | null, host: string | null): OwnSignIn {
  if (!facts) return no("the machine's sign-in settings could not be read");
  if (!facts.server) return no('no server process was found');
  const s = facts.signIn;
  if (!s) return no("the machine's image is older than the sign-in check, so it is not read");
  if (s.state === 'off') return no("the board's own sign-in is off");
  if (s.state === 'refused') return no('the server refuses its sign-in settings');
  if (s.mode !== 'better-auth') return no(`CW_SIGNIN is ${s.mode}, not better-auth`);
  if (!host) return no('the outputs name no host to sign in on');
  // The server takes a session on the sign-in address alone.
  if (s.origin !== `https://${host}`) return no(`the board's own sign-in is not on ${host}`);
  const { server } = facts;
  // An untrusted host answers 403 before any sign-in.
  const trusted = (server.CW_PROXIED_TRUSTED_HOSTS ?? '').split(',');
  if (!trusted.some((h) => h.trim().toLowerCase() === host))
    return no(`the server does not trust ${host}`);
  // Until the owner first signs in, the server still takes this application's stamp.
  const left = ACCESS_SETTINGS.filter((n) => (server[n] ?? '').trim() !== '');
  if (left.length > 0) return no(`the server still has ${left.join(', ')}`);
  return { on: true, why: `the board's own sign-in is on at ${host}` };
}

/** The address people open a project's board on, from the outputs. */
export function boardHost(outputs: TfOutputs, project: string): string | null {
  const h = signInHost(outputs, project);
  return 'host' in h ? h.host : null;
}

/**
 * An Access setting's answer on a project with no Access application, or null
 * for any other setting.
 */
export function noAccessAnswer(
  name: string,
  have: string | undefined,
  signIn: OwnSignIn,
): { answer: string; ok: boolean } | null {
  if (!(ACCESS_SETTINGS as readonly string[]).includes(name)) return null;
  if ((have ?? '').trim() !== '')
    return { answer: 'set on the server, and the project has no Access application', ok: false };
  return signIn.on
    ? { answer: `unset: no Access application, and ${signIn.why}`, ok: true }
    : { answer: `no Access application, and ${signIn.why}`, ok: false };
}
