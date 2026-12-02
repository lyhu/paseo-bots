import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useMemo } from "react";
import { ensureBotHomeRpc, mountRpc, systemPromptRpc } from "../../shared/rpc";
import { planNewChat, startNewChat, type StartChatPorts, type StartChatRequest } from "./start";

/**
 * Binds the new-chat recipe to the plugin's RPCs. `start` keeps the same
 * contract as a chat pane's `onStart` plus its title; callers only add their
 * own navigation and query invalidation around it.
 */
export function useChatStarter(): {
  start(request: StartChatRequest): Promise<string>;
  plan(request: StartChatRequest): ReturnType<typeof planNewChat>;
} {
  const ensureHome = useRpc(ensureBotHomeRpc);
  const compose = useRpc(systemPromptRpc);
  const mount = useRpc(mountRpc);
  const ports = useMemo<StartChatPorts>(() => ({
    ensureHome: (input) => ensureHome(input),
    compose: (input) => compose(input),
    mount: (input) => mount(input),
  }), [ensureHome, compose, mount]);
  const start = useCallback((request: StartChatRequest) => startNewChat(ports, request), [ports]);
  const plan = useCallback((request: StartChatRequest) => planNewChat(ports, request), [ports]);
  return { start, plan };
}
