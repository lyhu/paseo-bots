import type { PaseoApi } from "../../paseo";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { interactionRestoreRpc } from "../../../shared/interaction";
import { ChatTimeline, emptyWindow, type ChatEntry, type TimelineWindow } from "./timeline";

const noop = () => {};
const EMPTY_STATE: ChatState = { ...emptyWindow(), loadOlder: noop, retry: noop };

/** What a chat pane reads: the visible window plus the two actions it can trigger. */
export interface ChatState extends TimelineWindow {
  /** Loads the previous page of history (Paseo pages 40 projected items). */
  loadOlder(): void;
  retry(): void;
}

/**
 * Live chat state for one agent, backed by its session timeline. The window,
 * warm snapshot and pagination generations belong to {@link ChatTimeline}; this
 * hook only binds it to React and keeps the public {@link ChatState} shape stable.
 *
 * `hostKey` scopes the warm snapshot: returning to the same chat on the same
 * host shows its last window immediately, while another host's chat never can.
 */
export function useChat(api: PaseoApi | null, agentId: string | null, restoreCards = true, hostKey = "local"): ChatState {
  const restore = useRpc(interactionRestoreRpc);
  const restoreRef = useRef(restore);
  restoreRef.current = restore;
  const [state, setState] = useState<ChatState>(EMPTY_STATE);
  const timeline = useRef<ChatTimeline | null>(null);
  const loadOlder = useCallback(() => { timeline.current?.loadOlder(); }, []);
  const retry = useCallback(() => { timeline.current?.retry(); }, []);

  useEffect(() => {
    if (!api || !agentId) {
      timeline.current = null;
      setState(EMPTY_STATE);
      return;
    }
    const session = new ChatTimeline({
      handle: api.agents.ref(agentId),
      hostKey,
      agentId,
      restoreCards,
      restore: () => restoreRef.current({ agentId }),
      onWindow: (window) => setState({ ...window, loadOlder, retry }),
    });
    timeline.current = session;
    void session.start();
    return () => {
      session.dispose();
      if (timeline.current === session) timeline.current = null;
    };
  }, [api, agentId, restoreCards, hostKey, loadOlder, retry]);

  return { ...state, loadOlder, retry };
}

/** Used by transcripts outside a chat pane (the whole history, page by page). */
export type { ChatEntry };
