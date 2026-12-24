/**
 * `@claude-workspaces/app-kit/agent-connect`: a person using an app makes one
 * link, pastes it to their own Claude agent, and the agent connects to that
 * app. See `agent-connect.ts`.
 */
export * from './agent-connect.ts';
export { type ConnectCall, type ConnectGuide, askToConnect } from './connect-page.ts';
export {
  type ConnectErrorName,
  type ConnectRefusal,
  hasRight,
  refusalResponse,
  rightRefusal,
} from './connect-refusals.ts';
