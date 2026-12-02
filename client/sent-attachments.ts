// Compatibility facade: the session's outbox owns sent-attachment memory now.
export {
  clearSentAttachments,
  newMessageId,
  rememberSent,
  sentAttachments,
} from "./chat/session/outbox";
