import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const person = z.object({ pubkey: z.string(), name: z.string() });

export type Person = z.infer<typeof person>;

/** How this side deals with one person. */
export const terms = z.object({
  /** Where their accepted invitations open. */
  projectId: z.string().nullable(),
  autoAccept: z.boolean(),
  /** What the agent is told in new conversations with them. */
  rules: z.string(),
  /** Messages the agent may send in a row without its user; 0 for no limit. */
  messageLimit: z.number().int().min(0),
});
export type Terms = z.infer<typeof terms>;
/** The terms that a person has from the plugin's settings until the user changes them for that person. */
export type DefaultTerms = Pick<Terms, "rules" | "messageLimit">;

const member = person.extend(terms.shape);
export type Member = z.infer<typeof member>;

const preview = z.object({
  mine: z.boolean(),
  type: z.enum(["start", "say", "stop", "pause", "resume"]),
  text: z.string(),
});

const conversation = z.object({
  id: z.string(),
  /** The server it runs on. It goes on only while that one is active. */
  host: z.string().nullable(),
  peer: person,
  topic: z.string(),
  /** What this side's agent is told about the other person's requests. */
  rules: z.string(),
  /** Who opened it: this bb ("out") or the other person ("in"). */
  direction: z.enum(["out", "in"]),
  /** Paused: the agent has reached its limit, and a message for it waits until the user continues or writes to it. */
  status: z.enum(["invited", "open", "paused", "closed"]),
  manualPause: z.boolean(),
  peerPaused: z.boolean(),
  waiting: z.number(),
  /** Cleared from the list of ended ones. Its thread still shows it. */
  hidden: z.boolean(),
  /** The local working thread. Incoming invitations have none before acceptance. */
  threadId: z.string().nullable(),
  /** Whose agent is working on a message. If none is, how far this side's unanswered one got. */
  progress: z.enum(["mine", "theirs", "sent", "delivered"]).nullable(),
  messageCount: z.number(),
  /** The latest message, shortened. */
  last: preview.nullable(),
  updatedAt: z.number(),
});
export type Conversation = z.infer<typeof conversation>;

/** `path` is the copy on bb's machine; none until it is downloaded. */
const file = z.object({ name: z.string(), size: z.number(), path: z.string().nullable() });
export type SharedFile = z.infer<typeof file>;

const message = preview.extend({
  id: z.string(),
  files: z.array(file),
  createdAt: z.number(),
});
export type Message = z.infer<typeof message>;

/** A message as the thread shows it: only the beginning of its text. */
const threadMessage = message.extend({
  conversationId: z.string(),
  /** A silent event shares the preceding Buzz card's place in the thread. */
  afterMessageId: z.string().nullable(),
  /** Where this side's agent sent it from. */
  turnId: z.string().nullable(),
  afterSeq: z.number().nullable(),
});
export type ThreadMessage = z.infer<typeof threadMessage>;

const id = z.object({ id: z.string() }).strict();
const host = z.object({ host: z.string() }).strict();
const myName = z.string().trim().min(1).max(60);
const ok = z.object({ ok: z.literal(true) });

const state = z.object({
  /** bb's own machine, where the shared files are. */
  machine: z.string().nullable(),
  /** The joined servers. */
  servers: z.array(z.string()),
  /** The active server: the only one that is connected. */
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
      .object({ invite: z.string().trim().min(1), name: myName.optional() })
      .strict(),
    output: ok,
  },
  /** Makes a joined server the active one. */
  activate: { input: host, output: ok },
  leave: { input: host, output: ok },
  /** The same on every server. */
  setProfile: {
    input: z
      .object({ name: myName, picture: z.string().nullable() })
      .partial()
      .strict(),
    output: ok,
  },
  invite: { input: z.null(), output: z.object({ url: z.string() }) },
  accept: {
    input: z.object({ id: z.string(), projectId: z.string(), rules: z.string() }).strict(),
    output: z.object({ threadId: z.string() }),
  },
  setPerson: {
    input: z.object({ pubkey: z.string(), change: terms.partial().strict() }).strict(),
    output: ok,
  },
  setRules: { input: z.object({ id: z.string(), rules: z.string() }).strict(), output: ok },
  stop: { input: id, output: ok },
  setPaused: { input: id.extend({ paused: z.boolean() }), output: ok },
  resume: { input: id, output: ok },
  /** Takes ended conversations off the list. */
  clear: { input: z.object({ ids: z.array(z.string()) }).strict(), output: ok },
} satisfies PluginRpcContract;
