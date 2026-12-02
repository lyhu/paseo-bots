// The public chat hook stays here for existing callers; the session module owns
// the window, warm snapshot, and the paging generations behind it.
export { useChat, type ChatState } from "./chat/session/useChat";
export { fullTimeline, type ChatEntry } from "./chat/session/timeline";
