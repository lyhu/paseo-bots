import { useSyncExternalStore } from "react";
import type { PaseoAgentSendOptions, PaseoApi } from "../../paseo";
import type { ComposerAttachment, WireAttachment } from "../../../shared/attachments";
import { toWire } from "../../../shared/attachments";
import { expandLearn } from "../../../shared/skills";
import { activeTurnBehaviorFor, enqueue, takeQueued, type QueuedMessage, type SendBehavior } from "../composer/logic";

// The session's outgoing side: messages the user sent from this app, the
// per-chat queue behind a busy agent, and the one place a message leaves here.

// ---------------------------------------------------------------- sent attachments

// Paseo's timeline keeps only the text of user messages, so attachments sent
// from this app are remembered for the session, like Paseo's own composer does.
interface Sent {
  messageId: string;
  text: string;
  attachments: ComposerAttachment[];
}

const sent: Sent[] = [];

export function rememberSent(messageId: string, text: string, attachments: ComposerAttachment[]): void {
  if (attachments.length > 0) sent.push({ messageId, text, attachments });
}

/** Matches by message id, then by text for providers that assign their own ids. */
export function sentAttachments(item: { text: string; messageId?: string; clientMessageId?: string }): ComposerAttachment[] {
  const ids = [item.messageId, item.clientMessageId].filter(Boolean);
  return (sent.find((entry) => ids.includes(entry.messageId)) ?? sent.find((entry) => entry.text === item.text.trim()))?.attachments ?? [];
}

export function newMessageId(): string {
  return "msg-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** Test hook: forgets every remembered send. */
export function clearSentAttachments(): void {
  sent.length = 0;
}

// ---------------------------------------------------------------- send queue

// Queued messages live for the session, per chat, like Paseo's session-store queue.
const queues = new Map<string, QueuedMessage[]>();
const listeners = new Set<() => void>();
const EMPTY_QUEUE: QueuedMessage[] = [];

function emitQueue(): void {
  for (const listener of listeners) listener();
}

function subscribeQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readQueue(key: string): QueuedMessage[] {
  return queues.get(key) ?? EMPTY_QUEUE;
}

function writeQueue(key: string, next: QueuedMessage[]): void {
  if (next.length === 0) queues.delete(key);
  else queues.set(key, next);
  emitQueue();
}

export function queueMessage(key: string, message: QueuedMessage): void {
  writeQueue(key, enqueue(readQueue(key), message));
}

export function takeQueuedMessage(key: string, id: string): QueuedMessage | null {
  const { item, rest } = takeQueued(readQueue(key), id);
  if (item) writeQueue(key, rest);
  return item;
}

/** Puts a message back at the front after a failed send. */
export function requeueFront(key: string, message: QueuedMessage): void {
  writeQueue(key, [message, ...readQueue(key).filter((entry) => entry.id !== message.id)]);
}

export function readQueued(key: string): QueuedMessage[] {
  return readQueue(key);
}

/** Test hook: drops every queued message. */
export function clearQueues(): void {
  queues.clear();
  emitQueue();
}

/** React binding for the queue (`useSyncExternalStore`); the queue itself is plain state. */
export function useQueue(key: string): QueuedMessage[] {
  return useSyncExternalStore(
    subscribeQueue,
    () => readQueue(key),
    () => readQueue(key),
  );
}

// ---------------------------------------------------------------- send

export interface OutgoingMessage {
  text: string;
  messageId: string;
  images: { data: string; mimeType: string }[];
  attachments: WireAttachment[];
}

export interface DeliverInput {
  api: PaseoApi | null;
  agentId: string | null;
  /** The bot's host runs this plugin's tools (so /learn expands there). */
  isLocal: boolean;
  message: { text: string; attachments: ComposerAttachment[] };
  sendBehavior: SendBehavior;
  /** Starts a new chat when there is no agent yet (the chat's first message). */
  onStart(message: OutgoingMessage): Promise<void>;
}

/**
 * Sends one composer message: to the open agent, or as a new chat's first
 * message. Remembers its attachments before the network so the timeline row
 * can show them.
 */
export async function deliverOutgoing(input: DeliverInput): Promise<void> {
  const typed = input.message.text.trim();
  // /learn only works where the plugin's tools are mounted (bots on this host).
  const outgoing = (input.agentId && input.isLocal ? expandLearn(typed) : null) ?? (typed || "See the attached files.");
  const messageId = newMessageId();
  const wire = toWire(input.message.attachments);
  rememberSent(messageId, outgoing, input.message.attachments);
  if (input.agentId && input.api) {
    // `activeTurnBehavior` is forwarded to the daemon as-is (send_agent_message_request).
    const options = {
      messageId,
      activeTurnBehavior: activeTurnBehaviorFor(input.sendBehavior),
      ...(wire.images.length ? { images: wire.images } : {}),
      ...(wire.attachments.length ? { attachments: wire.attachments } : {}),
    } as PaseoAgentSendOptions;
    await input.api.agents.ref(input.agentId).send(outgoing, options);
  } else {
    await input.onStart({ text: outgoing, messageId, ...wire });
  }
}
