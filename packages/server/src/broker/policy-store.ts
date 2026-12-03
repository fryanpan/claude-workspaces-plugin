/**
 * Where the broker's policies are kept, and why an agent cannot change one.
 *
 * One file, `<dataDir>/broker/policies.json` (mode 600), holding one signed
 * value per verb. Each value is a `TokenFormat` (`auth/signed-token.ts`)
 * under its own key domain, `cw-broker-policy-v1`, derived from the server's
 * key file. Its payload names the verb, so a value signed for one verb never
 * verifies as another's.
 *
 * WHO CAN CHANGE A POLICY:
 *  - The one writer is `set`, called only by the owner's route
 *    (`routes/broker.ts`), which demands a person proof that resolves to the
 *    owner, from the server's own page. No MCP verb and no agent route
 *    reaches it.
 *  - A file write is not a policy change. The file is re-read on every
 *    call, and an entry whose signature fails, whose verb does not match
 *    its key, or that is older than one this process has already seen, is
 *    treated as no policy: the verb is refused, and `tampered` names it. A
 *    deleted file refuses everything.
 *
 * KNOWN GAP: a process running as the owner's OS user, outside a lead's
 * wall, can read the key file and so could sign a value of its own. A
 * walled lead cannot read the data dir (`docs/process/lead-sandbox.md`).
 * And a value the owner set earlier can be put back after a server restart,
 * because the newest-seen time is held in memory.
 */
import { join } from 'node:path';
import { type TokenFormat, mintToken, tokenKey, verifyToken } from '../auth/signed-token.ts';
import { readJsonFile, writeJsonFile } from '../inbox/json-file.ts';
import { BROKER_VERBS, type BrokerVerb, isBrokerVerb } from './catalog.ts';
import { type VerbPolicy, parsePolicy } from './policy.ts';

const TAG = 'bp1';

export interface PolicyClaims {
  verb: BrokerVerb;
  policy: VerbPolicy;
  setAt: number;
  setBy: string;
}

export const brokerPolicyFormat: TokenFormat<PolicyClaims> = {
  keyDomain: 'cw-broker-policy-v1',
  tags: [TAG],
  encode: (c) => `${TAG}.${Buffer.from(JSON.stringify(c), 'utf8').toString('base64url')}`,
  decode(payload) {
    const [tag, body, ...rest] = payload.split('.');
    if (tag !== TAG || !body || rest.length) return null;
    try {
      const c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      if (!isBrokerVerb(c.verb) || typeof c.setAt !== 'number' || typeof c.setBy !== 'string') {
        return null;
      }
      const parsed = parsePolicy(c.verb, c.policy);
      if (!parsed.ok) return null;
      return { verb: c.verb, policy: parsed.policy, setAt: c.setAt, setBy: c.setBy };
    } catch {
      return null;
    }
  },
  expiresAt: () => null,
};

interface PolicyFile {
  version: 1;
  entries: Record<string, string>;
}

export interface StoredPolicy {
  policy: VerbPolicy;
  setAt: number;
  setBy: string;
}

export interface PolicyRead {
  policies: Partial<Record<BrokerVerb, StoredPolicy>>;
  /** Verbs whose stored value did not verify, and so count as no policy. */
  tampered: BrokerVerb[];
}

/** The one file the store reads and writes. */
export function brokerPolicyPath(dataDir: string): string {
  return join(dataDir, 'broker', 'policies.json');
}

export class BrokerPolicyStore {
  private readonly path: string;
  private readonly key: string;
  private readonly newest = new Map<BrokerVerb, number>();

  constructor(
    dataDir: string,
    baseKey: string,
    private readonly now: () => number = Date.now,
  ) {
    this.path = brokerPolicyPath(dataDir);
    this.key = tokenKey(baseKey, brokerPolicyFormat);
  }

  private file(): PolicyFile {
    const read = readJsonFile<PolicyFile>(this.path, { version: 1, entries: {} }, this.now());
    const entries = read.value?.entries;
    return {
      version: 1,
      entries: entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {},
    };
  }

  /** Every verb's policy as it stands on disk, verified. */
  read(): PolicyRead {
    const { entries } = this.file();
    const policies: PolicyRead['policies'] = {};
    const tampered: BrokerVerb[] = [];
    for (const verb of BROKER_VERBS) {
      const value = entries[verb];
      if (value === undefined) continue;
      const v = typeof value === 'string' ? verifyToken(brokerPolicyFormat, value, this.key) : null;
      const claims = v?.ok ? v.claims : null;
      if (!claims || claims.verb !== verb || claims.setAt < (this.newest.get(verb) ?? 0)) {
        tampered.push(verb);
        continue;
      }
      this.newest.set(verb, claims.setAt);
      policies[verb] = { policy: claims.policy, setAt: claims.setAt, setBy: claims.setBy };
    }
    return { policies, tampered };
  }

  get(verb: BrokerVerb): StoredPolicy | null {
    return this.read().policies[verb] ?? null;
  }

  /** The owner's write. The caller has already proved the owner. */
  set(verb: BrokerVerb, policy: VerbPolicy, setBy: string): StoredPolicy {
    const file = this.file();
    const setAt = Math.max(this.now(), (this.newest.get(verb) ?? 0) + 1);
    file.entries[verb] = mintToken(brokerPolicyFormat, { verb, policy, setAt, setBy }, this.key);
    writeJsonFile(this.path, file);
    this.newest.set(verb, setAt);
    return { policy, setAt, setBy };
  }
}
