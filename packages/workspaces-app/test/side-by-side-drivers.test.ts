/** `sideBySide` against a small driver script, with no browser. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { sideBySide } from './side-by-side-drivers.ts';

let dir = '';
let driver = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'side-by-side-'));
  driver = join(dir, 'driver.ts');
  // `meet` proves two runs overlap: each leaves its own file and answers only
  // once it has seen the other's.
  writeFileSync(
    driver,
    `import { existsSync, writeFileSync } from 'node:fs';
const [what, mine, other] = process.argv.slice(2);
if (what === 'fail') { console.error('the reason'); process.exit(3); }
if (what === 'mute') process.exit(0);
writeFileSync(mine, '');
while (!existsSync(other)) await Bun.sleep(5);
console.log('noise before the reading');
console.log(JSON.stringify({ mine }));
`,
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('runs them at the same time and answers in the order asked', async () => {
  const [a, b] = [join(dir, 'a'), join(dir, 'b')];
  const runs = await sideBySide<{ mine: string }>(
    driver,
    [
      ['meet', a, b],
      ['meet', b, a],
    ],
    20_000,
  );
  expect(runs).toEqual([{ mine: a }, { mine: b }]);
}, 30_000);

it('fails with what the driver wrote to stderr', async () => {
  await expect(sideBySide(driver, [['fail']], 20_000)).rejects.toThrow(/exited 3:\nthe reason/);
}, 30_000);

it('fails when a driver ends well but prints no reading', async () => {
  await expect(sideBySide(driver, [['mute']], 20_000)).rejects.toThrow(/printed no JSON/);
}, 30_000);
