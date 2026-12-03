/**
 * ── The broker, as a registered feature ──
 *
 * The policy store under `<dataDir>/broker/`, signed with a key derived
 * from the server's key file, and the Google transport reading the owner's
 * grant from the Keychain. Tests hand their own transport
 * (`opts.brokerTransport`), so no test reaches Google.
 *
 * Every caller is held to its own agent token always, whatever
 * `requireAgentToken` says, as the inbox post is.
 */
import { authorizeAgentCaller, refuseNonLocalAgentCaller } from '../auth/agent-token.ts';
import { Broker } from '../broker/broker.ts';
import { createBrokerSignin } from '../broker/google-signin.ts';
import { brokerGoogleFetch, googleTransport } from '../broker/google.ts';
import { BrokerPolicyStore } from '../broker/policy-store.ts';
import type { FeatureModule } from '../feature-module.ts';
import { systemKeychain } from '../inbox/send-keychain.ts';
import { BROKER_CHANGED, BROKER_CHANNEL } from '../page-nudges.ts';
import { storeSecret } from '../secret-store.ts';
import { type BrokerOwnerContext, handleBrokerOwnerRoutes } from './broker-owner.ts';
import { type BrokerRoutesContext, handleBrokerRoutes } from './broker.ts';
import type { FeatureDeps } from './feature-routes-context.ts';

export const brokerFeature: FeatureModule<FeatureDeps> = {
  name: 'broker',
  start: (deps) => {
    const { dataDir, opts, requestAddress, agentTokenKey, j } = deps;
    const policies = new BrokerPolicyStore(dataDir, deps.cookieKey());
    const changed = () => deps.nudgePage(BROKER_CHANNEL, BROKER_CHANGED);
    const broker = new Broker({
      policies,
      transport:
        opts.brokerTransport ??
        googleTransport({ keychain: systemKeychain(), fetch: brokerGoogleFetch() }),
      ...(opts.brokerLog ? { log: opts.brokerLog } : {}),
    });
    const ctx: BrokerRoutesContext = {
      broker,
      policies,
      ownerLabel: () => opts.ownerEmail ?? 'owner',
      refuseNonLocal: (req) => refuseNonLocalAgentCaller(req, requestAddress(req)),
      authorizeAgent: (req, agentId) =>
        authorizeAgentCaller({
          agentId,
          req,
          address: requestAddress(req),
          key: agentTokenKey(),
          requireToken: true,
        }),
      boardTokenHeld: deps.boardTokenHeld,
      changed,
      j,
    };
    const owner: BrokerOwnerContext = {
      signin: createBrokerSignin(
        opts.brokerSignin ?? {
          keychain: systemKeychain(),
          store: (service, value) => storeSecret(service, value),
          fetch: brokerGoogleFetch(),
        },
      ),
      policies,
      boards: () =>
        deps.taskStore
          .listWorkspaces()
          .filter((w) => deps.isBoardLive(w.id))
          .map((w) => ({ id: w.id, name: w.name })),
      page: () => deps.settingsPage('Agents on your Google account'),
      stream: () => deps.pageStream(BROKER_CHANNEL),
      changed,
      j,
    };
    return {
      routes: async (rq) =>
        (await handleBrokerOwnerRoutes(owner, rq)) ?? handleBrokerRoutes(ctx, rq),
    };
  },
};
