/** The shared sign-in service's names and keys (`auth/signin-broker-client.ts`). */
import { describe, expect, it } from 'bun:test';
import {
  SIGNIN_BROKER_ORIGIN,
  brokerGoogleClient,
  brokerSecretFor,
} from '../src/auth/signin-broker-client.ts';

const MASTER = 'fixture-master-key-for-tests-only-0123456789abcdef';
const HOST = 'riverbend-workspaces.fryanpan.com';

describe('brokerSecretFor', () => {
  it('is one value per host, whatever its case, and never the master key', () => {
    const secret = brokerSecretFor(MASTER, HOST);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(brokerSecretFor(MASTER, HOST.toUpperCase())).toBe(secret);
    expect(brokerSecretFor(MASTER, 'saltmarsh-workspaces.fryanpan.com')).not.toBe(secret);
    expect(brokerSecretFor(`${MASTER}x`, HOST)).not.toBe(secret);
  });

  it('refuses a master key too short to be one', () => {
    expect(() => brokerSecretFor('', HOST)).toThrow('too short');
    expect(() => brokerSecretFor('pasted', HOST)).toThrow('too short');
  });
});

describe('brokerGoogleClient', () => {
  it('names the board by its host and sends every step to the service', () => {
    const client = brokerGoogleClient(HOST, 'secret');
    expect(client.clientId).toBe(HOST);
    expect(client.clientSecret).toBe('secret');
    expect(client.broker).toBe(SIGNIN_BROKER_ORIGIN);
    for (const url of Object.values(client.endpoints ?? {})) {
      expect(new URL(url).origin).toBe(SIGNIN_BROKER_ORIGIN);
    }
  });
});
