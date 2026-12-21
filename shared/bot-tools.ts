// The plugin's own tools, served to every local bot chat as the MCP server
// "bots": other bots, past chats, the setup, and proposals (skills, routines,
// setup changes, app connections) the user confirms in the chat.

export const TOOLS_MCP_NAME = "bots";

// The one place tool names live. A name here without a handler in
// server/tools/index.ts would be preapproved without being callable, so
// tests/tools.test.ts keeps the two sets equal.
export const BOT_TOOL_NAMES = ["list_bots", "ask_bot", "check_chat", "search_chats", "get_setup", "propose_skill", "propose_routine", "propose_changes", "show_card", "list_routines", "run_routine", "cancel_routine_run", "create_task", "dispatch_task", "report_done", "accept_task", "list_tasks", "get_task", "heartbeat", "gate_create", "inbox_list", "inbox_ack", "block_task", "unblock_task", "list_projects", "discover_projects", "link_projects", "unlink_project", "update_project_notes", "delegate_task", "message_agent", "check_agent", "list_my_agents", "stop_agent", "create_workspace", "project_activity", "fleet_overview", "create_project"] as const;
export type BotToolName = (typeof BOT_TOOL_NAMES)[number];

/**
 * Tools that only read or only propose something the user confirms, so they
 * run without a permission prompt. Asking another bot is left to the bot's
 * "Contact other bots" setting.
 */
export const QUIET_TOOLS: readonly BotToolName[] = ["list_bots", "check_chat", "search_chats", "get_setup", "propose_skill", "propose_routine", "propose_changes", "show_card", "list_routines", "list_tasks", "get_task", "inbox_list", "inbox_ack", "list_projects", "discover_projects", "link_projects", "update_project_notes", "check_agent", "list_my_agents", "project_activity", "fleet_overview"];

/**
 * The bot tool a timeline tool call is, whatever the provider calls it:
 * Claude `mcp__bots__ask_bot`, Codex `bots.ask_bot`, others `bots_ask_bot`.
 */
export function botToolName(name: string): BotToolName | null {
  const match = /^(?:mcp__)?bots(?:__|\.|_)([a-z_]+)$/.exec(name.trim());
  const tool = match?.[1];
  return tool && (BOT_TOOL_NAMES as readonly string[]).includes(tool) ? (tool as BotToolName) : null;
}

/** Providers that accept exact MCP tool grants (Paseo refuses the chat for others). */
export function supportsToolGrants(provider: string): boolean {
  return /^(claude|codex|opencode)(\b|$)/.test(provider);
}

/** The prompt section for the plugin's own tools, given to chats that get them (bots on the plugin's host). */
export function botToolsPrompt(canAsk: boolean): string {
  const others = canAsk ? "list_bots to see the other bots, ask_bot to ask one for help (pass chat_id to continue its conversation), and check_chat to read its progress. When asking for live collection, use wait: false and notify: true unless the user requests manual checks. End your turn after reporting progress. The first completion update may just announce dispatches. Wait for the actual results from every requested host" : "list_bots to see the other bots";
  return `Your own tools come from the MCP server "bots". Use propose_routine for your own recurring or webhook-started work (rather than Paseo schedules) and propose_skill to keep a way of working for next time. Use list_routines for your schedules and run history; run_routine starts an existing routine and cancel_routine_run stops its active run when the user asks. Keep the same run request key when retrying. When the user asks you to set up or change bots, teams, skills, MCP servers or defaults, read get_setup and put all the changes in one propose_changes call. The user confirms proposals on a card in the chat. Use show_card to present an editable draft, an action to confirm, choices, or a short form. Finish your turn after showing a card; the user's answer arrives in this chat. Cards must not request passwords or secrets. Use search_chats to look through your past chats and daily log, and ${others}. Work on other Paseo machines goes through your linked projects: list_projects, delegate_task to start an agent there, check_agent or wait for its report, and update_project_notes to remember what each project is for.`;
}
