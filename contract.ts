import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const person = z.object({ pubkey: z.string(), name: z.string() });

export type Person = z.infer<typeof person>;

const question = z.object({ text: z.string(), options: z.array(z.string()) });
export type Question = z.infer<typeof question>;

const conversation = z.object({
  id: z.string(),
  peer: person,
  topic: z.string(),
  /** Who opened it: this bb ("out") or the other person ("in"). */
  direction: z.enum(["out", "in"]),
  status: z.enum(["invited", "open", "paused", "closed"]),
  /** The thread of this bb's negotiator; null until it has something to answer. */
  threadId: z.string().nullable(),
  /** The thread that asked for the conversation and gets its result. */
  parentThreadId: z.string().nullable(),
  /** This side wrote last, so the other one has to answer. */
  waiting: z.boolean(),
  /** What the agent wants to know from its owner before it goes on. */
  question: question.nullable(),
  /** The agent cannot go on: it needs an approval in its thread, or its turn failed. */
  trouble: z.enum(["approval", "failure"]).nullable(),
  messageCount: z.number(),
  updatedAt: z.number(),
});
export type Conversation = z.infer<typeof conversation>;

const message = z.object({
  id: z.string(),
  mine: z.boolean(),
  type: z.enum(["start", "say", "done", "stop"]),
  text: z.string(),
  files: z.array(
    z.object({ name: z.string(), size: z.number(), downloadable: z.boolean() }),
  ),
  createdAt: z.number(),
});
export type Message = z.infer<typeof message>;

const id = z.object({ id: z.string() }).strict();
const ok = z.object({ ok: z.literal(true) });

const state = z.object({
  host: z.string().nullable(),
  connection: z.enum(["offline", "connecting", "online"]),
  error: z.string().nullable(),
  me: person,
  canInvite: z.boolean(),
  people: z.array(person),
  conversations: z.array(conversation),
  rules: z.string(),
  /** Pictures as data URLs, by pubkey; people without one are missing. */
  pictures: z.record(z.string(), z.string()),
});
export type BuzzState = z.infer<typeof state>;

// Not `defineRpcContract`: the app imports this file, and an installed plugin has no SDK to bundle it from.
export const rpcContract = {
  state: { input: z.null(), output: state, tags: () => ["buzz"] },
  messages: { input: id, output: z.object({ messages: z.array(message) }), tags: () => ["buzz"] },
  join: {
    input: z
      .object({ invite: z.string().trim().min(1), name: z.string().trim().min(1).max(60) })
      .strict(),
    output: ok,
  },
  setPicture: { input: z.object({ picture: z.string().nullable() }).strict(), output: ok },
  invite: { input: z.null(), output: z.object({ url: z.string() }) },
  accept: {
    input: z.object({ id: z.string(), projectId: z.string(), rules: z.string().max(8000) }).strict(),
    output: z.object({ threadId: z.string() }),
  },
  stop: { input: id, output: ok },
  resume: { input: id, output: ok },
  answer: { input: z.object({ id: z.string(), text: z.string().trim().min(1).max(8000) }).strict(), output: ok },
} satisfies PluginRpcContract;
