import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const person = z.object({ pubkey: z.string(), name: z.string() });

export type Person = z.infer<typeof person>;

const rules = z.string().max(8000);

/** How this side deals with one person. */
const terms = z.object({
  /** Where their accepted invitations open. */
  projectId: z.string().nullable(),
  autoAccept: z.boolean(),
  /** What the agent is told in new conversations with them. */
  rules,
  /** Messages the agent may send before it waits for its user; 0 for no limit. */
  messageLimit: z.number().int().min(0).max(1000),
});
export type Terms = z.infer<typeof terms>;

const member = person.extend(terms.shape);
export type Member = z.infer<typeof member>;

const conversation = z.object({
  id: z.string(),
  peer: person,
  topic: z.string(),
  /** What this side's agent is told about the other person's requests. */
  rules: z.string(),
  /** Who opened it: this bb ("out") or the other person ("in"). */
  direction: z.enum(["out", "in"]),
  status: z.enum(["invited", "open", "paused", "closed"]),
  /** The local working thread. Incoming invitations have none before acceptance. */
  threadId: z.string().nullable(),
  messageCount: z.number(),
  /** The latest message, shortened. */
  last: z.object({ mine: z.boolean(), text: z.string() }).nullable(),
  updatedAt: z.number(),
});
export type Conversation = z.infer<typeof conversation>;

const message = z.object({
  id: z.string(),
  mine: z.boolean(),
  type: z.enum(["start", "say", "stop"]),
  text: z.string(),
  files: z.array(
    z.object({ name: z.string(), size: z.number(), downloadable: z.boolean() }),
  ),
  createdAt: z.number(),
});
export type Message = z.infer<typeof message>;

/** A message as the thread shows it: only the beginning of its text. */
const threadMessage = z.object({
  id: z.string(),
  conversationId: z.string(),
  mine: z.boolean(),
  type: message.shape.type,
  text: z.string(),
  files: z.array(z.string()),
  /** Where this side's agent sent it from. */
  turnId: z.string().nullable(),
  afterSeq: z.number().nullable(),
});
export type ThreadMessage = z.infer<typeof threadMessage>;

const id = z.object({ id: z.string() }).strict();
const ok = z.object({ ok: z.literal(true) });

const state = z.object({
  host: z.string().nullable(),
  connection: z.enum(["offline", "connecting", "online"]),
  error: z.string().nullable(),
  me: person,
  canInvite: z.boolean(),
  people: z.array(member),
  conversations: z.array(conversation),
  /** Pictures as data URLs, by pubkey; people without one are missing. */
  pictures: z.record(z.string(), z.string()),
});
export type BuzzState = z.infer<typeof state>;

// Not `defineRpcContract`: the app imports this file, and an installed plugin has no SDK to bundle it from.
export const rpcContract = {
  state: { input: z.null(), output: state, tags: () => ["buzz"] },
  messages: { input: id, output: z.object({ messages: z.array(message) }), tags: () => ["buzz"] },
  threadMessages: {
    input: z.object({ threadId: z.string() }).strict(),
    output: z.array(threadMessage),
    tags: () => ["buzz"],
  },
  join: {
    input: z
      .object({ invite: z.string().trim().min(1), name: z.string().trim().min(1).max(60) })
      .strict(),
    output: ok,
  },
  leave: { input: z.null(), output: ok },
  setProfile: {
    input: z
      .object({ name: z.string().trim().min(1).max(60), picture: z.string().nullable() })
      .partial()
      .strict(),
    output: ok,
  },
  invite: { input: z.null(), output: z.object({ url: z.string() }) },
  accept: {
    input: z.object({ id: z.string(), projectId: z.string(), rules }).strict(),
    output: z.object({ threadId: z.string() }),
  },
  setPerson: {
    input: z.object({ pubkey: z.string(), change: terms.partial().strict() }).strict(),
    output: ok,
  },
  setRules: { input: z.object({ id: z.string(), rules }).strict(), output: ok },
  stop: { input: id, output: ok },
  resume: { input: id, output: ok },
} satisfies PluginRpcContract;
