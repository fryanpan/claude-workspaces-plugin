/**
 * What each MCP tool answers a lead by the seat: an agent on its own machine
 * whose board token (`at2`) names the agent holding the board's lead seat.
 *
 * One row per tool. `seat-lead-every-tool.test.ts` calls every tool in
 * `TOOL_LIST` as that lead and holds each answer to its row, so a tool added
 * without a row fails, a tool refused without a reason fails, and a row that
 * says "refused" for a tool that works fails too.
 *
 * To add a tool: decide whether a lead off this machine should have it. Open
 * its route in `src/middleware/lead-scope.ts`, or write here why not.
 */

/** Open, and nothing on the way is refused for scope. */
interface Open {
  use: 'open';
  /** The request `lead-scope.ts` was widened for: it must be among those the
   *  tool sent, and must answer 2xx, or the status named. */
  sends?: readonly [method: string, path: RegExp, status?: number];
  /** The one 403 this tool may still meet, and why that is right. */
  unless?: { code: string; because: string };
}
/** Refused for scope, on purpose. */
interface Refused {
  use: 'refused';
  because: string;
}
/** Sends nothing to the server. */
interface Local {
  use: 'local';
  because: string;
}
export type ToolRow = Open | Refused | Local;

const open: Open = { use: 'open' };
const sends = (method: string, path: RegExp, status?: number): Open => ({
  use: 'open',
  sends: status === undefined ? [method, path] : [method, path, status],
});
const refused = (because: string): Refused => ({ use: 'refused', because });

/** A file bind is held to the folders registered for the board. */
const ROOTS: Open = {
  use: 'open',
  unless: {
    code: 'out_of_lead_scope',
    because:
      'The route opens, and takes only a file under a folder registered for the board, where the server has the contained file calls.',
  },
};

const HOST = 'It acts on folders of the machine the server runs on, which are not this lead’s.';
const SHARING = 'Who may reach a board is decided by the owner, not by a lead off this machine.';
const DELETES =
  'It destroys records for good. The archive tools do the same job and can be undone.';
const BOARDS = 'It makes, retires or restores a whole board, which the owner decides.';
const OTHER_BOARDS = 'It reads or writes records that belong to no single board.';
const DISPATCH =
  'A dispatch names a worktree on the server’s disk, and the server reads that folder. A lead on another machine has no worktree there.';

export const SEAT_LEAD_TOOLS: Readonly<Record<string, ToolRow>> = {
  // What to do next, and this session's own place on the board.
  next_tasks: sends('GET', /\/next$/),
  find_related_work: sends('GET', /\/related-work$/),
  heartbeat: sends('POST', /\/agents\/[^/]+\/heartbeat$/),
  leave_workspace: sends('DELETE', /\/agents\/[^/]+$/),
  attach_agent: open,
  list_agents: open,
  get_workspace: open,
  post_status: open,
  point_at: sends('POST', /\/point$/),
  watch_doc: open,
  unwatch_doc: open,
  list_watched_docs: open,
  observe_url: { use: 'local', because: 'It builds an address and calls nothing.' },

  // Tasks.
  list_tasks: open,
  create_tasks: open,
  spin_off_task: open,
  task_transition: open,
  assign_task: open,
  block_task: open,
  declare_wait: open,
  archive_task: open,
  unarchive_task: open,
  rewrite_task: open,
  report_done_when: open,
  set_task_goal: open,
  set_task_dependencies: open,
  set_task_schedule: open,
  link_refs: open,
  unlink_refs: open,
  list_backlinks: sends('POST', /\/refs:backlinks$/),
  report_dispatch: sends('POST', /\/dispatches\/[^/]+\/report$/),

  // Goals.
  set_goal_list: sends('PUT', /\/goals$/),
  rename_goal: open,
  reorder_goals: open,

  // Review items.
  add_review_item: open,
  answer_review_item: open,
  answer_decision: open,
  request_more_info: open,
  revise_review_item: sends('GET', /\/review-items\/[^/]+$/),
  withdraw_review_item: open,

  // Docs, their text and their names.
  list_docs: open,
  get_doc: open,
  doc_status: open,
  read_doc_outline: open,
  attach_doc: open,
  attach_markdown: ROOTS,
  set_doc_content: ROOTS,
  create_diff_review: ROOTS,
  find_and_replace: open,
  rewrite_thread_region: open,
  insert_after_thread: open,
  insert_blocks_after_thread: open,
  insert_blocks_at_anchor: open,
  insert_blocks_under_heading: open,
  apply_block_edits: open,
  create_anchor: open,
  edit_at_anchor: open,
  delete_anchor: open,
  delete_block_at_anchor: open,
  delete_blocks_in_range: open,
  delete_section: open,
  list_suggestions: open,
  accept_suggestion: open,
  reject_suggestion: open,
  resolve_all_suggestions: open,
  set_doc_title: sends('PUT', /\/docs\/[^/]+\/title$/),
  get_doc_metadata: sends('GET', /\/docs\/[^/]+\/metadata$/),
  // No schema governs the fixture doc, which is the route's own answer.
  set_doc_metadata: sends('PUT', /\/docs\/[^/]+\/metadata$/, 409),
  list_components: sends('GET', /\/docs\/[^/]+\/agent-components$/),
  get_component_state: open,
  set_component_state: open,
  // The fixture set is a folder with no changed files, so there is nothing to
  // group, which is the route's own answer.
  set_attachment_groups: sends('POST', /\/attachments\/[^/]+\/groups$/, 400),
  archive_doc: sends('POST', /\/docs\/[^/]+\/archive$/),
  unarchive_doc: sends('POST', /\/docs\/[^/]+\/unarchive$/),
  archive_attachment_set: sends('POST', /\/attachments\/[^/]+\/archive$/),
  unarchive_attachment_set: sends('POST', /\/attachments\/[^/]+\/unarchive$/),
  list_archived_attachments: sends('GET', /\/attachments$/),

  // The Library's folders, and whiteboards.
  list_folders: sends('GET', /\/library\/folders$/),
  create_folder: sends('POST', /\/library\/folders$/),
  rename_folder: sends('POST', /\/library\/folders\/[^/]+\/rename$/),
  move_folder: sends('POST', /\/library\/folders\/[^/]+\/move$/),
  archive_folder: sends('POST', /\/library\/folders\/[^/]+\/archive$/),
  unarchive_folder: sends('POST', /\/library\/folders\/[^/]+\/unarchive$/),
  move_doc_to_folder: sends('PUT', /\/library\/docs\/[^/]+\/folder$/),
  create_whiteboard: sends('POST', /\/whiteboards$/),
  get_whiteboard: sends('GET', /\/docs\/[^/]+\/whiteboard$/),
  draw_on_whiteboard: sends('POST', /\/docs\/[^/]+\/whiteboard$/),

  // Threads.
  list_threads: open,
  get_thread: open,
  create_thread: open,
  post_reply: open,
  edit_comment: open,
  resolve_thread: open,
  reopen_thread: open,
  set_thread_progress: sends('POST', /\/threads\/[^/]+\/progress$/),
  summarize_thread: open,

  // Speaking, meetings and people.
  answer_voice: open,
  read_chat_attachment: open,
  say_in_meeting: open,
  start_meeting: open,
  watch_person: open,
  show_person: open,
  confirm_person: open,
  reply_private: {
    use: 'open',
    unless: {
      code: 'not_your_person',
      because: 'An agent writes privately only to the person it is linked to, and none is here.',
    },
  },

  // Closed: the machine the server runs on.
  attach_folder: refused(`${HOST} A remote lead’s flow has not needed it.`),
  attach_mockup: refused(
    'It reads an HTML file off the server’s disk, outside the folders registered for the board.',
  ),
  attach_app: refused('It points the server at a dev server on its own loopback address.'),
  refresh_attachment_set: refused(
    `${HOST} It runs git again in the folder the set was made from, and nothing checks that folder against the board’s own.`,
  ),
  reparse_from_disk: refused(
    'It replaces a doc’s live text with the file on the server’s disk, which this lead cannot see.',
  ),
  move_doc_file: refused(HOST),
  move_doc_to_project: refused(HOST),
  import_tasks_markdown: refused('It reads a file from the server’s disk by its path.'),
  place_component: refused('It reads a component’s source file from the server’s disk.'),
  request_component_grant: refused('It asks the owner to open a folder of the server’s machine.'),
  register_worktree: refused(HOST),
  list_worktrees: refused(HOST),
  unregister_worktree: refused(HOST),
  mount_folder: refused(HOST),
  list_mounts: refused(HOST),
  unmount_folder: refused(HOST),
  set_project_privacy: refused(HOST),
  set_project_conventions: refused(HOST),
  read_project_conventions: refused(HOST),
  set_project_meetings: refused(HOST),
  request_plugin_refresh: refused('It changes the plugin installed on the server’s machine.'),
  register_dispatch: refused(DISPATCH),
  close_dispatch: refused(DISPATCH),
  broker_call: refused(
    'The broker answers only a lead on the server’s machine, through its board’s own socket.',
  ),

  // Closed: sharing, boards, the seat and deletes.
  share_workspace: refused(SHARING),
  set_share_audience: refused(SHARING),
  remove_share_member: refused(SHARING),
  set_share_member_role: refused(SHARING),
  set_share_ttl: refused(SHARING),
  list_shares: refused(SHARING),
  unshare: refused(SHARING),
  set_sharing_enabled: refused(SHARING),
  set_board_sharing_lock: refused(SHARING),
  set_workspace_lead: refused(
    'The seat is what makes this caller a lead, so only a caller on the server’s machine moves it.',
  ),
  create_workspace: refused(BOARDS),
  archive_workspace: refused(BOARDS),
  unretire_workspace: refused(BOARDS),
  delete_workspace: refused(DELETES),
  delete_doc: refused(DELETES),
  delete_attachment_set: refused(DELETES),

  // Closed: records no one board owns.
  post_inbox_rows: refused(OTHER_BOARDS),
  read_inbox_rows: refused(OTHER_BOARDS),
  coach_moment: refused(OTHER_BOARDS),
  rank_review_item: refused(`${OTHER_BOARDS} The rank orders the owner’s one queue.`),
  publish_chat_audit: refused(OTHER_BOARDS),
  get_unfiled_ask_count: refused(
    `${OTHER_BOARDS} The count is kept by display name, which a board token does not prove.`,
  ),
  set_github_subscriptions: refused(
    'It decides which repositories wake a board, through the server’s own GitHub credential.',
  ),
  link_review_item: refused(
    'The item it links can be on another board, and the route does not yet hold it to this one.',
  ),

  // Closed until somebody decides: settings of the board itself.
  rename_workspace: refused('A board setting the owner sees everywhere; not yet decided.'),
  set_parallelism_cap: refused(
    'It limits work on the server’s machine, which this lead does not run on; not yet decided.',
  ),
  set_review_item_criteria: refused(
    'It sets the rule this lead’s own asks are judged by; not yet decided.',
  ),
  set_board_embeds: refused(
    'It lets another origin’s pages load inside the board’s docs; not yet decided.',
  ),
};
