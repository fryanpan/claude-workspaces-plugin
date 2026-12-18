/**
 * Runs one browser driver several times at once, one process per argument
 * list, and answers each run's JSON in the order the lists were given.
 *
 * For a test file whose driver plays independent arms one after the other:
 * most of an arm is waiting (for audio to play, for images held back), so two
 * at once take little more than the longer one. Each process has its own
 * server and its own Chrome, so no arm can see another's state.
 */
import { spawn } from 'node:child_process';

/** Awaited rather than `spawnSync`, which would run them in turn. */
export function sideBySide<T>(
  driver: string,
  argLists: readonly (readonly string[])[],
  timeoutMs: number,
): Promise<T[]> {
  return Promise.all(argLists.map((args) => runOne<T>(driver, args, timeoutMs)));
}

function runOne<T>(driver: string, args: readonly string[], timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', [driver, ...args], { timeout: timeoutMs });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d;
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr += d;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`the driver (${args.join(' ')}) exited ${code}:\n${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as T);
      } catch {
        reject(new Error(`the driver (${args.join(' ')}) printed no JSON:\n${stderr}`));
      }
    });
  });
}
