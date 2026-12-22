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
// from this app are remembered per chat, like Paseo's own composer does.
// Keying by chat keeps the text fallback from matching another chat's message.
interface Sent {
  messageId: string;
  text: string;
  attachments: ComposerAttachment[];
}

const sent = new Map<string, Sent[]>();

export function rememberSent(sessionKey: string, messageId: string, text: string, attachments: ComposerAttachment[]): void {
  if (attachments.length === 0) return;
  const entries = sent.get(sessionKey) ?? [];
  entries.push({ messageId, text, attachments });
  sent.set(sessionKey, entries);
}

/** Matches by message id, then by text for providers that assign their own ids. */
export function sentAttachments(sessionKey: string, item: { text: string; messageId?: string; clientMessageId?: string }): ComposerAttachment[] {
  const entries = sent.get(sessionKey) ?? [];
  const ids = [item.messageId, item.clientMessageId].filter(Boolean);
  return (entries.find((entry) => ids.includes(entry.messageId)) ?? entries.find((entry) => entry.text === item.text.trim()))?.attachments ?? [];
}

/** A new chat starts under its draft key; its first row arrives under the agent id. */
export function moveSentAttachments(from: string, to: string): void {
  if (from === to) return;
  const entries = sent.get(from);
  if (!entries?.length) return;
  sent.delete(from);
  sent.set(to, [...(sent.get(to) ?? []), ...entries]);
}

export function newMessageId(): string {
  return "msg-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** Test hook: forgets every remembered send. */
export function clearSentAttachments(): void {
  sent.clear();
}

// ---------------------------------------------------------------- send queue

// Queued messages live for the session, per chat, like Paseo's session-store queue.
const queues = new Map<string, QueuedMessage[]>();
const pausedQueues = new Set<string>();
const listeners = new Set<() => void>();
const pauseListeners = new Set<() => void>();
const EMPTY_QUEUE: QueuedMessage[] = [];

function emitQueue(): void {
  for (const listener of listeners) listener();
}

function emitQueuePause(): void {
  for (const listener of pauseListeners) listener();
}

export function isQueuePaused(key: string): boolean {
  return pausedQueues.has(key);
}

export function setQueuePaused(key: string, value: boolean): void {
  if (pausedQueues.has(key) === value) return;
  if (value) pausedQueues.add(key);
  else pausedQueues.delete(key);
  emitQueuePause();
}

export function subscribeQueuePause(listener: () => void): () => void {
  pauseListeners.add(listener);
  return () => { pauseListeners.delete(listener); };
}

export function useQueuePaused(key: string): boolean {
  return useSyncExternalStore(subscribeQueuePause, () => isQueuePaused(key), () => isQueuePaused(key));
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

/** Test hook: drops every queued message and pause flag. */
export function clearQueues(): void {
  queues.clear();
  pausedQueues.clear();
  emitQueue();
  emitQueuePause();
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
  /** The chat this send belongs to; remembers attachments for its timeline. */
  sessionKey: string;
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
  rememberSent(input.sessionKey, messageId, outgoing, input.message.attachments);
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
