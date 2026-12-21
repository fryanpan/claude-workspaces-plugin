/**
 * Temporary. Does a closure made in a later pass of an async loop read an
 * earlier pass's variable once the loop's own code has been dropped and
 * compiled again? JSC drops code that has not been entered for a while.
 * `SHAPE=loop|function LOOKS=n REST=ms GC=1`.
 */
const LOOKS = Number(process.env.LOOKS ?? 400);
const REST = Number(process.env.REST ?? 0);
const gc = process.env.GC === '1';
const bad: string[] = [];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until<T>(read: () => Promise<T | null> | T | null): Promise<T> {
  while (true) {
    const v = await read();
    if (v !== null) return v;
    await sleep(0);
  }
}
async function rest(): Promise<void> {
  const end = performance.now() + REST;
  do {
    await sleep(Math.min(REST, 500));
    if (gc) Bun.gc(true);
  } while (performance.now() < end);
}
const voice: Array<{ transcript: string }> = [];

async function onePass(n: number): Promise<void> {
  const said = `question ${n}`;
  const page = { read: async () => said };
  let looks = 0;
  const seen = await until(async () => {
    const from = await page.read();
    return ++looks >= LOOKS ? from : null;
  });
  if (!seen.endsWith(` ${n}`)) bad.push(`pass ${n} asked page "${seen}"`);
  setTimeout(() => voice.push({ transcript: `question ${n}` }), LOOKS / 4);
  const frame = await until(() => voice.find((v) => v.transcript === said) ?? null);
  if (!frame.transcript.endsWith(` ${n}`)) bad.push(`pass ${n} found "${frame.transcript}"`);
  await rest();
}

async function loop(): Promise<void> {
  for (const n of [1, 2, 3, 4]) {
    const said = `question ${n}`;
    const page = { read: async () => said };
    let looks = 0;
    let calls = 0;
    const seen = await until(async () => {
      const from = await page.read();
      return ++looks >= LOOKS ? from : null;
    });
    calls++;
    if (!seen.endsWith(` ${n}`)) bad.push(`pass ${n} asked page "${seen}"`);
    setTimeout(() => voice.push({ transcript: `question ${n}` }), LOOKS / 4);
    const frame = await until(() => voice.find((v) => v.transcript === said) ?? null);
    if (!frame.transcript.endsWith(` ${n}`)) bad.push(`pass ${n} found "${frame.transcript}"`);
    if (calls > 0) await rest();
  }
}

const cut = setTimeout(() => {
  console.log(`HUNG ${bad.join('; ')}`);
  process.exit(8);
}, 60_000);
if (process.env.SHAPE === 'function') for (const n of [1, 2, 3, 4]) await onePass(n);
else await loop();
clearTimeout(cut);
if (bad.length > 0) console.log(`WRONG ${bad.join('; ')}`);
process.exit(bad.length > 0 ? 7 : 0);
