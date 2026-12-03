import type { Hono } from 'hono';
/**
 * Server routes, called through Hono's typed client.
 *
 * Each type named here is a server app or route contract
 * (`packages/server/src/routes/mounts-api.ts`, and the `*-contract.ts`
 * modules beside it, re-exported as types from `routes/contracts.ts`). Only the
 * TYPE crosses the package line — `import type` is erased from the bundle —
 * so a field the server renames, or a route it moves, fails
 * `bun run typecheck` at the tool that sends it.
 *
 * Every request still goes through `http`, the one REST call every tool
 * uses (`http-client.ts`): it resolves the server's address per request,
 * adds the agent token for the paths that need one, retries the one refusal
 * that is safe to retry, and throws on a non-2xx with the method, path and
 * status in front. So the client is given a placeholder origin, and its
 * `fetch` hands the method, path and body to `http` and wraps the parsed
 * answer back up for the client to read.
 *
 * `hc` does not encode path parameters, so a caller passes each one through
 * `encodeURIComponent`, as the hand-spelled paths did.
 */
import { hc } from 'hono/client';
import type {
  AgentMachineContract,
  AgentNotesContract,
  AttachmentsContract,
  BrokerContract,
  DispatchesContract,
  DocComponentsContract,
  DocEditsContract,
  DocFileContract,
  DocLifecycleContract,
  DocThreadsContract,
  InboxContract,
  LeadChatFilesContract,
  LeadMeetingContract,
  LibraryFoldersContract,
  MountsApi,
  PersonContract,
  ReviewItemsContract,
  ShareContract,
  TaskBoardContract,
  TaskContentContract,
  TaskStateContract,
  WhiteboardContract,
  WorkspaceAgentsContract,
  WorkspaceBoardContract,
} from '../../server/src/routes/contracts.ts';

/** The REST call `http-client.ts` builds; throws on a non-2xx. */
type Http = (method: string, path: string, body?: unknown) => Promise<unknown>;

/** Never dialled: `http` puts the real server's address in front of the path. */
const PLACEHOLDER_ORIGIN = 'http://claude-workspaces.invalid';

// biome-ignore lint/suspicious/noExplicitAny: hc's own bound on the app type.
function typedClient<App extends Hono<any, any, any>>(http: Http) {
  return hc<App>(PLACEHOLDER_ORIGIN, {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      const data = await http(init?.method ?? 'GET', `${url.pathname}${url.search}`, body);
      return Response.json(data);
    },
  });
}

export const mountsClient = (http: Http) => typedClient<MountsApi>(http);
export const docThreadsClient = (http: Http) => typedClient<DocThreadsContract>(http);
export const docEditsClient = (http: Http) => typedClient<DocEditsContract>(http);
export const docLifecycleClient = (http: Http) => typedClient<DocLifecycleContract>(http);
export const attachmentsClient = (http: Http) => typedClient<AttachmentsContract>(http);
export const shareClient = (http: Http) => typedClient<ShareContract>(http);
export const agentNotesClient = (http: Http) => typedClient<AgentNotesContract>(http);
export const taskStateClient = (http: Http) => typedClient<TaskStateContract>(http);
export const taskContentClient = (http: Http) => typedClient<TaskContentContract>(http);
export const taskBoardClient = (http: Http) => typedClient<TaskBoardContract>(http);
export const reviewItemsClient = (http: Http) => typedClient<ReviewItemsContract>(http);
export const libraryFoldersClient = (http: Http) => typedClient<LibraryFoldersContract>(http);
export const docComponentsClient = (http: Http) => typedClient<DocComponentsContract>(http);
export const personClient = (http: Http) => typedClient<PersonContract>(http);
export const whiteboardClient = (http: Http) => typedClient<WhiteboardContract>(http);
export const inboxClient = (http: Http) => typedClient<InboxContract>(http);
export const brokerClient = (http: Http) => typedClient<BrokerContract>(http);
export const leadChatFilesClient = (http: Http) => typedClient<LeadChatFilesContract>(http);
export const workspaceBoardClient = (http: Http) => typedClient<WorkspaceBoardContract>(http);
export const workspaceAgentsClient = (http: Http) => typedClient<WorkspaceAgentsContract>(http);
export const dispatchesClient = (http: Http) => typedClient<DispatchesContract>(http);
export const docFileClient = (http: Http) => typedClient<DocFileContract>(http);
export const leadMeetingClient = (http: Http) => typedClient<LeadMeetingContract>(http);
export const agentMachineClient = (http: Http) => typedClient<AgentMachineContract>(http);
