/**
 * A Keychain holding secret cards, in memory, for the broker's tests: what
 * `cardRead` decodes and what `storeSecret` would write. Synthetic values.
 */
import { SECRET_ACCOUNT, storedSecretService } from '@claude-workspaces/core/secret-name';
import type { BrokerSigninDeps } from '../src/broker/google-signin.ts';

export function fakeCards(values: Record<string, string>) {
  const held = new Map<string, string>();
  for (const [name, v] of Object.entries(values)) {
    held.set(storedSecretService(name), Buffer.from(v).toString('base64'));
  }
  const stored: Array<{ service: string; value: string }> = [];
  const deps: Pick<BrokerSigninDeps, 'keychain' | 'store'> = {
    keychain: {
      has: (service, account) => account === SECRET_ACCOUNT && held.has(service),
      read: (service, account) => (account === SECRET_ACCOUNT ? (held.get(service) ?? null) : null),
    },
    store: async (service, value) => {
      stored.push({ service, value });
      held.set(storedSecretService(service), Buffer.from(value).toString('base64'));
      return { ok: true };
    },
  };
  return { deps, stored };
}
