/**
 * Temporary. Does a closure made in a later pass of a loop read an earlier
 * pass's variable? `<shape> <polls>`: polls per pass before the answer comes.
 * Exits 1 and says where when one does.
 */
const [shape = 'loop', pollsArg = '100'] = process.argv.slice(2);
const polls = Number(pollsArg);
const PASSES = 6;
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const bad: string[] = [];

async function until<T>(read: () => Promise<T | null> | T | null): Promise<T> {
  while (true) {
    const v = await read();
    if (v !== null) return v;
    if (polls < 2000) await tick();
  }
}

interface Frame {
  transcript: string;
}
const voice: Frame[] = [];

/** The two reads the drivers make: a find on a list, and a call on a page. */
async function pass(n: number): Promise<void> {
  const said = `question ${n}`;
  const page = { tag: n, read: async () => n };
  let asked = 0;
  const frame = await until(() => {
    if (++asked === polls) voice.push({ transcript: `question ${n}` });
    return voice.find((v) => v.transcript === said) ?? null;
  });
  if (frame.transcript !== said) bad.push(`pass ${n} found "${frame.transcript}"`);
  let looks = 0;
  const seen = await until(async () => {
    const tag = await page.read();
    return tag !== n || ++looks === polls ? tag : null;
  });
  if (seen !== n) bad.push(`pass ${n} read page ${seen}`);
}

async function loop(): Promise<void> {
  for (const n of Array.from({ length: PASSES }, (_, i) => i + 1)) {
    const said = `question ${n}`;
    const page = { tag: n, read: async () => n };
    let asked = 0;
    const answer = { transcript: `question ${n}` };
    const frame = await until(() => {
      if (++asked === polls) voice.push(answer);
      if (asked > polls * 3) return { transcript: 'nothing' };
      return voice.find((v) => v.transcript === said) ?? null;
    });
    if (frame.transcript !== answer.transcript) bad.push(`pass ${n} found "${frame.transcript}"`);
    const want = page.tag;
    let looks = 0;
    const seen = await until(async () => {
      const tag = await page.read();
      return ++looks >= polls || tag !== want ? tag : null;
    });
    if (seen !== want) bad.push(`pass ${n} read page ${seen}`);
  }
}

if (shape === 'loop') await loop();
else for (let n = 1; n <= PASSES; n++) await pass(n);
if (bad.length > 0) console.log(bad.join('; '));
process.exit(bad.length > 0 ? 1 : 0);
