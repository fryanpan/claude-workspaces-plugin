/**
 * The signature on an answer given on Home for another server: what it
 * grants, every way it is refused, and the key file it is made with.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { type KeyObject, createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANSWER_SKEW_MS,
  ANSWER_TTL_MS,
  HomeAnswerNonces,
  MAX_ANSWER_TEXT,
  type SignedHomeAnswer,
  generateAnswerKeys,
  parseAnswerPublicKey,
  signHomeAnswer,
  verifyHomeAnswer,
} from '../src/auth/home-answer-signature.ts';
import { readAnswerKey } from '../src/home-remotes-config.ts';

const T0 = 1_800_000_000_000;
const ORIGIN = 'https://riverbend.harborlight.test';
const BOARD = 'w-riverbend';
const pair = () => {
  const made = generateAnswerKeys();
  return { key: createPrivateKey(made.privateKey), pub: parseAnswerPublicKey(made.publicKey) };
};
const { key, pub } = pair();
const answer = {
  aud: ORIGIN,
  boardId: BOARD,
  key: `${BOARD}:task-review:t-1:r-1`,
  since: T0 - 60_000,
  text: 'Friday',
  optionId: 'fri',
};
const nonces = () => new HomeAnswerNonces(T0 - 3_600_000);
const check = (
  signed: unknown,
  over: { origin?: string; boardId?: string; nonces?: HomeAnswerNonces; now?: number } = {},
) => {
  const { now = T0, ...rest } = over;
  const expected = { key: pub as KeyObject, origin: ORIGIN, boardId: BOARD, nonces: nonces() };
  const result = verifyHomeAnswer(signed, { ...expected, ...rest }, now);
  return result.ok ? result.claims : result.reason;
};
/** The claims with one of them changed and the signature left as it was. */
const tampered = (s: SignedHomeAnswer, over: Record<string, unknown>): SignedHomeAnswer => ({
  ...s,
  claims: Buffer.from(
    JSON.stringify({
      ...(JSON.parse(Buffer.from(s.claims, 'base64url').toString()) as object),
      ...over,
    }),
  ).toString('base64url'),
});

describe('a signed answer', () => {
  it('attests to exactly what was signed', () => {
    expect(check(signHomeAnswer(key, answer, T0))).toMatchObject({ ...answer, issuedAt: T0 });
  });

  it('is refused for another server, another board, or under another key', () => {
    const signed = signHomeAnswer(key, answer, T0);
    expect(check(signed, { origin: 'https://saltmarsh.harborlight.test' })).toBe('wrong_server');
    expect(check(signed, { boardId: 'w-saltmarsh' })).toBe('wrong_board');
    expect(check(signHomeAnswer(pair().key, answer, T0))).toBe('bad_signature');
  });

  it.each([
    ['the words', { text: 'Monday' }],
    ['the option', { optionId: 'mon' }],
    ['the item', { key: `${BOARD}:task-review:t-2:r-2` }],
    ['the question it answers', { since: T0 }],
    ['the time', { issuedAt: T0 + 5_000 }],
    ['the nonce', { nonce: 'another' }],
  ])('is refused once %s changed', (_what, over) => {
    expect(check(tampered(signHomeAnswer(key, answer, T0), over))).toBe('bad_signature');
  });

  it('expires, and is refused from a clock too far ahead', () => {
    const signed = signHomeAnswer(key, answer, T0);
    expect(check(signed, { now: T0 + ANSWER_TTL_MS - 1 })).toMatchObject({ text: 'Friday' });
    expect(check(signed, { now: T0 + ANSWER_TTL_MS })).toBe('expired');
    expect(check(signed, { now: T0 - ANSWER_SKEW_MS })).toMatchObject({ text: 'Friday' });
    expect(check(signed, { now: T0 - ANSWER_SKEW_MS - 1 })).toBe('expired');
  });

  it('works once, for as long as it would otherwise be good', () => {
    const seen = nonces();
    const signed = signHomeAnswer(key, answer, T0);
    expect(check(signed, { nonces: seen })).toMatchObject({ text: 'Friday' });
    expect(check(signed, { nonces: seen, now: T0 + ANSWER_TTL_MS - 1 })).toBe('replayed');
    // The same answer signed again is a new signature.
    expect(check(signHomeAnswer(key, answer, T0), { nonces: seen })).toMatchObject({
      text: 'Friday',
    });
  });

  it('is refused when the last process may already have taken it', () => {
    const signed = signHomeAnswer(key, answer, T0);
    expect(check(signed, { nonces: new HomeAnswerNonces(T0) })).toBe('replayed');
    expect(check(signed, { nonces: new HomeAnswerNonces(T0 - ANSWER_SKEW_MS) })).toMatchObject({
      text: 'Friday',
    });
  });

  it('does not let a refused signature use up a nonce', () => {
    const seen = nonces();
    const signed = signHomeAnswer(key, answer, T0);
    expect(check(signed, { nonces: seen, boardId: 'w-saltmarsh' })).toBe('wrong_board');
    expect(check(signed, { nonces: seen })).toMatchObject({ text: 'Friday' });
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['no signature', { claims: 'e30' }],
    ['a short signature', { claims: 'e30', signature: 'abc' }],
    ['claims that are not base64url', { claims: '{"v":1}', signature: 'A'.repeat(86) }],
  ])('reads %s as malformed', (_what, raw) => {
    expect(check(raw)).toBe('malformed');
  });

  it('refuses claims that are signed and still wrong', () => {
    const bad = (over: Record<string, unknown>) =>
      check(signHomeAnswer(key, { ...answer, ...over } as typeof answer, T0));
    expect(bad({ text: '' })).toBe('malformed');
    expect(bad({ text: 'x'.repeat(MAX_ANSWER_TEXT + 1) })).toBe('malformed');
    expect(bad({ since: 1.5 })).toBe('malformed');
    expect(bad({ optionId: 7 })).toBe('malformed');
  });
});

describe('the keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-answer-key-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, contents: string, mode = 0o600) => {
    const path = join(dir, name);
    writeFileSync(path, contents);
    chmodSync(path, mode);
    return path;
  };

  it('reads a private key only its owner can open', () => {
    const { privateKey } = generateAnswerKeys();
    expect(readAnswerKey(file('good', privateKey))).not.toHaveProperty('error');
    expect(readAnswerKey(file('open', privateKey, 0o640))).toHaveProperty('error');
  });

  it('refuses a missing file, a directory, another kind of key, and text', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    for (const path of [join(dir, 'none'), dir, file('rsa', rsa), file('text', 'not a key')]) {
      expect(readAnswerKey(path)).toHaveProperty('error');
    }
  });

  it('never repeats the file in the reason', () => {
    expect(JSON.stringify(readAnswerKey(file('odd', 'saltmarsh-contents')))).not.toContain(
      'saltmarsh-contents',
    );
  });

  it('refuses a public key that is not one line of 32 bytes', () => {
    for (const value of ['', 'abc', `${'A'.repeat(43)}\n`, 'A'.repeat(44)]) {
      expect(parseAnswerPublicKey(value)).toBeNull();
    }
  });
});
