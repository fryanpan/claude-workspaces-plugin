/**
 * The RSA key a test's fake Cloudflare Access signs with, made once per test
 * process and shared by every file in it.
 *
 * Generating one takes 50 to 300 ms of CPU, and some sixty files made a fresh
 * one each, several of them once per case. What those tests hold fixed is the
 * token: its audience, issuer, email and age. Which key signed it does not
 * matter so long as the verifier was given the public half. A test about a
 * token signed by the WRONG key generates its second key itself with `jose`,
 * so the two can never be the same one.
 */
import { generateKeyPair } from 'jose';

export type SigningKeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

let made: Promise<SigningKeyPair> | undefined;

/** An RS256 pair. The private half is not extractable, as `jose` defaults. */
export function signingKeyPair(): Promise<SigningKeyPair> {
  made ??= generateKeyPair('RS256');
  return made;
}
