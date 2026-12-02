// One chat's client session: the visible timeline window (with its warm cache
// and pagination generations), the durable composer draft, the per-chat send
// queue, sent-attachment memory, and the single send entry point.
//
// Callers keep importing `useChat` from `client/useChat`; this index is the
// cohesive surface for code that wants more than the pane's chat state.

export { useChat, useChat as useChatSession, type ChatState } from "./useChat";
export { ChatTimeline, emptyWindow, fullTimeline, type ChatEntry, type TimelineWindow } from "./timeline";
export {
  clearQueues,
  clearSentAttachments,
  deliverOutgoing,
  moveSentAttachments,
  newMessageId,
  queueMessage,
  readQueued,
  rememberSent,
  requeueFront,
  sentAttachments,
  takeQueuedMessage,
  useQueue,
  type DeliverInput,
  type OutgoingMessage,
} from "./outbox";
export {
  insertDraftText,
  useDraftAttachmentPending,
  useDraftCreationPending,
  useDraftStore,
  useQueuePaused,
} from "../composer/drafts";
export { ComposerDraftStore } from "../composer/draft-store";
