#!/usr/bin/env bun
/**
 * Hide the project names in a GitHub Actions job's public log.
 *
 *   bun infra/project-machine/mask-names.ts
 *
 * GitHub masks a whole secret, not the names inside one, so a job that is
 * given a list of projects must register each name itself. This runs as a
 * step of its own before any step that could print one; a mask holds for the
 * rest of the job. It prints `::add-mask::` lines, which the runner reads and
 * does not show, and a count.
 *
 * It reads whichever of these the step's `env` names. One that is named and
 * empty fails the job: a step that could not hide the names must stop before
 * the step that would print them.
 *
 *   CW_PROJECT_MACHINES  the machine list (`machine-list.ts`); may be empty beside
 *                        a router config, where it adds only retired projects
 *   CF_ROUTER_CONFIG     the router config, for its project labels
 *   CF_ACCESS_CONFIG     the Access config, for its labels and service token
 *                        names; may be empty, as a plan's may
 *   CF_ROTATE_REQUEST    the service token to rotate (`rotate-token.ts`)
 *
 * A mask covers the log alone. A job name, an environment, an input, a
 * pull-request comment and an artifact name are written without it, so those
 * carry a machine's number instead (`machines.ts matrix`, `plan-summary.ts`).
 */
import { parseRotateRequest } from '../cloudflare/rotate-request.ts';
import { tokenServices } from '../cloudflare/service-tokens.ts';
import { actionsMask } from '../handoff/items.ts';
import { LIST_ENV } from './machine-list.ts';

type Env = Record<string, string | undefined>;

const SOURCES = [LIST_ENV, 'CF_ROUTER_CONFIG', 'CF_ACCESS_CONFIG', 'CF_ROTATE_REQUEST'] as const;
/**
 * Access has no config until somebody writes one. A job that works on the
 * router config takes its projects from there, so the list is an extra for it:
 * it names a project taken off the config, which a failed destroy prints.
 */
const mayBeEmpty = (source: string, env: Env): boolean =>
  source === 'CF_ACCESS_CONFIG' || (source === LIST_ENV && env.CF_ROUTER_CONFIG !== undefined);

const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const strings = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string');

/** A project name in each spelling a log line gives it: an app, a variable, a title. */
export function spellings(project: string): string[] {
  const under = project.replaceAll('-', '_');
  return [
    project,
    under,
    project.toUpperCase(),
    under.toUpperCase(),
    project.charAt(0).toUpperCase() + project.slice(1),
  ];
}

function parse(name: string, text: string): Record<string, unknown> {
  try {
    return obj(JSON.parse(text));
  } catch {
    // Never the parser's message: it quotes the text.
    throw new Error(`${name} is not JSON`);
  }
}

/**
 * Every value to hide. It reads each field loosely and leaves judging the
 * list to `parseMachineList`, so a list that will be refused still has its
 * names hidden from the line that refuses it.
 */
export function namesToHide(env: Env): string[] {
  const out = new Set<string>();
  const project = (p: unknown) => {
    for (const name of strings(p)) for (const s of spellings(name)) out.add(s);
  };
  const named = SOURCES.filter((s) => env[s] !== undefined);
  if (named.length === 0) throw new Error(`name one of ${SOURCES.join(', ')} in the step's env`);
  for (const source of named) {
    const text = env[source]?.trim() ?? '';
    if (text === '') {
      if (mayBeEmpty(source, env)) continue;
      throw new Error(`${source} is empty, so its names cannot be hidden`);
    }
    if (source === 'CF_ROTATE_REQUEST') {
      const { name } = parseRotateRequest(text);
      out.add(name);
      out.add(tokenServices(name).secret);
      out.add(tokenServices(name).clientId);
      continue;
    }
    const o = parse(source, text);
    if (source === LIST_ENV) {
      for (const raw of Array.isArray(o.machines) ? o.machines : []) {
        const m = obj(raw);
        project(m.project);
        for (const k of ['pushRepos', 'sharePushRepos', 'leadBoard', 'leadToken', 'seedBoard'])
          for (const v of strings(m[k])) out.add(v);
      }
      for (const raw of Array.isArray(o.retired) ? o.retired : []) project(obj(raw).project);
      continue;
    }
    for (const [label, p] of Object.entries(obj(o.projects))) {
      project(label);
      for (const t of strings(obj(p).serviceTokens)) {
        out.add(t);
        out.add(t.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'));
      }
    }
  }
  // A one-letter mask would blank most of a log and hide no name. A number
  // would hide a machine's, and GitHub drops an output that holds a mask.
  return [...out].filter((v) => v.trim().length > 1 && !/^\d+$/.test(v));
}

if (import.meta.main) {
  try {
    const names = namesToHide(process.env);
    if (names.length === 0) throw new Error('the list names no project, so nothing was hidden');
    const mask = actionsMask(process.env, (s) => process.stdout.write(s));
    for (const n of names) mask(n);
    console.log('[mask-names] the project names are hidden from here on');
  } catch (e) {
    console.error(`[mask-names] FAILED: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
