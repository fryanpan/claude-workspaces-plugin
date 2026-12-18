/**
 * Which hosts serve a board. The shared sign-in service accepts these and no
 * others (`infra/signin-broker/`), and `machine:deploy` asks the same question
 * before it gives a project that service. Here, and not beside the service,
 * because a project machine's image and releases carry this folder.
 */
import { projectOfHost } from './worker.js';

/** The Mac's own board host, and the name every project's host is built from. */
export const ONE_ADDRESS = 'workspaces.fryanpan.com';

/**
 * Is `host` the Mac's address, or what the board router accepts as a
 * project's hostname? The router's own function reads it, so the two cannot
 * disagree.
 */
export const isBoardHost = (host: string): boolean =>
  host === ONE_ADDRESS || projectOfHost(host, ONE_ADDRESS) !== null;
