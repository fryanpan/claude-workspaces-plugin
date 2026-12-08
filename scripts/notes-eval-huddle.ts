#!/usr/bin/env bun
/**
 * Do the faults of a solo huddle and a two-person meeting come back?
 *
 *   bun run notes:huddle                       # one run of each, capped at $0.50
 *   bun run notes:huddle --runs 3 --max-usd 1
 *   bun run notes:huddle --only solo           # or --only pair
 *   bun run notes:huddle --instructions <file> # score another prompt
 *   bun run notes:huddle --notes-out <dir>     # keep each run's notes
 *
 * WHAT IT MEASURES. Two invented meetings (`notes-huddle-fixtures.ts`), each
 * played through the REAL composer and the real server sinks, tick by tick,
 * and scored in code (`notes-huddle-score.ts`): the six faults of a solo
 * huddle, plus whether its requests to the assistant changed the notes, and
 * the four structure faults of a two-person meeting.
 *
 * ON DEMAND ONLY, on the eval credential (`eval-credential.ts`), never prod's.
 * A run of both meetings is sixteen Haiku composes, about $0.03.
 * `--max-usd` stops the run before the next call once the spend passes it.
 * Exits 1 when any reading failed on any run.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHaikuNotesComposer } from '../packages/server/src/meeting-notes-composer.ts';
import { readKeychainPassword } from '../packages/server/src/share/keychain.ts';
import { createNotesTickHarness } from '../packages/server/test/notes-tick-harness.ts';
import { EVAL_CREDENTIAL_HELP, resolveEvalCredentialFrom } from './eval-credential.ts';
import {
  type HuddleTick,
  PAIR_DOC_TITLE,
  PAIR_NAMES,
  PAIR_TICKS,
  SOLO_DOC_TITLE,
  SOLO_TICKS,
} from './notes-huddle-fixtures.ts';
import { type FaultReading, scorePair, scoreSolo } from './notes-huddle-score.ts';

/** Haiku 4.5, dollars per token; cache writes at 1.25x, reads at 0.1x. */
const INPUT = 1 / 1_000_000;
const OUTPUT = 5 / 1_000_000;

interface Options {
  runs: number;
  maxUsd: number;
  only?: 'solo' | 'pair';
  instructions?: string;
  notesOut?: string;
}

function parseArgs(argv: readonly string[]): Options {
  const opts: Options = { runs: 1, maxUsd: 0.5 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--runs') opts.runs = Number(next());
    else if (a === '--max-usd') opts.maxUsd = Number(next());
    else if (a === '--only') {
      const v = next();
      if (v !== 'solo' && v !== 'pair') throw new Error('--only wants solo or pair');
      opts.only = v;
    } else if (a === '--instructions') opts.instructions = readFileSync(next(), 'utf8');
    else if (a === '--notes-out') opts.notesOut = next();
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(opts.runs) || opts.runs < 1) throw new Error('--runs wants a count');
  if (!Number.isFinite(opts.maxUsd) || opts.maxUsd <= 0) throw new Error('--max-usd wants dollars');
  return opts;
}

interface Meeting {
  name: 'solo' | 'pair';
  title: string;
  ticks: readonly HuddleTick[];
  names?: Readonly<Record<string, string>>;
  score: (md: string) => FaultReading[];
}

const MEETINGS: readonly Meeting[] = [
  { name: 'solo', title: SOLO_DOC_TITLE, ticks: SOLO_TICKS, score: scoreSolo },
  { name: 'pair', title: PAIR_DOC_TITLE, ticks: PAIR_TICKS, names: PAIR_NAMES, score: scorePair },
];

async function main(argv: readonly string[]): Promise<number> {
  const opts = parseArgs(argv);
  const key = resolveEvalCredentialFrom(undefined, readKeychainPassword, process.env);
  if (!key) {
    console.error(EVAL_CREDENTIAL_HELP);
    return 2;
  }
  let spent = 0;
  const counting = Object.assign(
    async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
      if (spent >= opts.maxUsd) throw new Error(`spend cap $${opts.maxUsd} reached`);
      const res = await globalThis.fetch(input as string, init);
      const body = (await res
        .clone()
        .json()
        .catch(() => null)) as { usage?: Record<string, number> } | null;
      const u = body?.usage ?? {};
      spent +=
        (u.input_tokens ?? 0) * INPUT +
        (u.cache_creation_input_tokens ?? 0) * INPUT * 1.25 +
        (u.cache_read_input_tokens ?? 0) * INPUT * 0.1 +
        (u.output_tokens ?? 0) * OUTPUT;
      return res;
    },
    { preconnect: globalThis.fetch.preconnect },
  ) as typeof fetch;
  const composer = createHaikuNotesComposer({
    apiKey: key.kind === 'key' ? key.value : undefined,
    fetchImpl: counting,
    ...(opts.instructions ? { instructions: (): string => opts.instructions as string } : {}),
  });
  if (!composer) throw new Error('no composer: the eval credential did not resolve');

  const tally = new Map<string, { ok: number; of: number }>();
  for (const meeting of MEETINGS) {
    if (opts.only && opts.only !== meeting.name) continue;
    for (let run = 1; run <= opts.runs; run++) {
      const harness = createNotesTickHarness({
        docId: `d-huddle-${meeting.name}-${run}`,
        meetingId: `m-huddle-${meeting.name}-${run}`,
        docTitle: meeting.title,
        tickTimeoutMs: 60_000,
        compose: async (input) => {
          const edits = await composer.compose(input);
          // CW_HUDDLE_OPS=1 prints what each tick answered: the only way to
          // tell a rule the model ignored from one the pipeline undid.
          if (process.env.CW_HUDDLE_OPS === '1') {
            const said = input.tick.turns.map((t) => t.text).join(' ');
            console.log(`  [ops] "${said.slice(0, 70)}" => ${JSON.stringify(edits)}`);
          }
          return edits;
        },
      });
      for (const [label, name] of Object.entries(meeting.names ?? {})) {
        harness.nameSpeaker(label, name);
      }
      let failed = 0;
      for (const tick of meeting.ticks) {
        try {
          await harness.speak(...tick.turns);
        } catch (err) {
          failed++;
          console.error(`  ${meeting.name} run ${run}: compose failed — ${String(err)}`);
        }
      }
      await harness
        .end()
        .catch((err) => console.error(`  ${meeting.name} run ${run}: end failed — ${err}`));
      const notes = harness.markdown();
      if (opts.notesOut) {
        mkdirSync(opts.notesOut, { recursive: true });
        writeFileSync(join(opts.notesOut, `${meeting.name}-run-${run}.md`), notes);
      }
      console.log(`${meeting.name} run ${run}${failed > 0 ? ` (${failed} composes failed)` : ''}`);
      for (const r of meeting.score(notes)) {
        console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.fault} — ${r.why}`);
        const t = tally.get(r.fault) ?? { ok: 0, of: 0 };
        tally.set(r.fault, { ok: t.ok + (r.ok ? 1 : 0), of: t.of + 1 });
      }
    }
  }
  console.log('');
  let anyFailed = false;
  for (const [fault, t] of tally) {
    if (t.ok < t.of) anyFailed = true;
    console.log(`${t.ok}/${t.of}  ${fault}`);
  }
  console.log(`spent: $${spent.toFixed(4)}`);
  return anyFailed ? 1 : 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
