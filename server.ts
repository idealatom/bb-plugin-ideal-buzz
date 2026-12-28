import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { userInfo } from "node:os";
import { Readable } from "node:stream";
import { createReadStream } from "node:fs";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { BuzzClient, parseInvite, parsePicture, type Incoming, type Member, type Profile } from "./buzz.js";
import { rpcContract, type Conversation } from "./contract.js";
import { DEFAULT_RULES, fence, negotiatorPrompt, type Part, type PromptMessage } from "./prompts.js";
import { Store, type ConversationRow, type MessageRow } from "./store.js";

export { rpcContract };

const MAX_TEXT = 40_000;
const RETRY_MS = [1_000, 3_000, 10_000, 30_000];

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const failure = (error: unknown) => ({
  ...text(error instanceof Error ? error.message : String(error)),
  isError: true,
});

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    displayName: { type: "string", label: "Your name in Buzz", default: userInfo().username },
    rules: {
      type: "string",
      label: "Rules for your agent",
      description: "How your agent answers other people's agents. You can adjust them when you accept a conversation.",
      experimental_multiline: true,
      default: DEFAULT_RULES,
    },
    messageLimit: {
      type: "number",
      label: "Messages before a pause",
      description: "After this many messages your agent waits until you let it go on. 0 means no limit.",
      experimental_schema: z.number().int().min(0),
      default: 10,
    },
    secretKey: {
      type: "string",
      label: "Identity key",
      description: "Created automatically. Whoever has it can write as you.",
      secret: true,
    },
  });
  if (!(await settings.get()).secretKey)
    await settings.experimental_set({ secretKey: randomBytes(32).toString("hex") });

  const store = new Store(bb.storage);
  const profiles = new Map<string, Profile>();
  let members: Member[] = [];
  let client: BuzzClient | null = null;
  let connection: "offline" | "connecting" | "online" = "offline";
  let connectionError: string | null = null;
  let me = "";
  let wake = () => {};

  const changed = () => bb.realtime.publish("changed", null);
  const nameOf = (pubkey: string) => profiles.get(pubkey)?.name ?? `${pubkey.slice(0, 8)}…`;
  const online = () => {
    if (!client || connection !== "online") throw new Error("Buzz is not connected right now");
    return client;
  };
  const myProfile = async (): Promise<Profile> => ({
    name: (await settings.get()).displayName,
    picture: (await bb.storage.kv.get<string>("picture")) ?? null,
  });
  const existing = (id: string) => {
    const row = store.conversation(id);
    if (!row) throw new Error("There is no such conversation");
    return row;
  };
  const limitReached = async (row: ConversationRow) => {
    const { messageLimit } = await settings.get();
    return messageLimit > 0 && row.sent >= messageLimit;
  };
  const reconnect = () => {
    client?.close();
    wake();
  };
  settings.onChange((next, previous) => {
    if (next.displayName !== previous.displayName || next.secretKey !== previous.secretKey) reconnect();
  });

  // ---- Talking to threads ----

  const toInput = (parts: Part[]) =>
    parts.map(({ text, hidden }, index) => ({
      type: "text" as const,
      // bb shows the visible parts as one text with nothing in between.
      text: !hidden && parts.slice(index + 1).some((part) => !part.hidden) ? `${text}\n\n` : text,
      mentions: [],
      ...(hidden ? { visibility: "agent-only" as const } : {}),
    }));
  const send = (threadId: string, parts: Part[]) =>
    bb.sdk.threads.send({ threadId, mode: "auto", input: toInput(parts) });
  const TELL_USER: Part = { text: "Tell the user the outcome.", hidden: true };

  /** Saves attached files where the agent can open them and returns lines that name them. */
  async function fetchFiles(row: MessageRow): Promise<string[]> {
    const directory = join(await bb.storage.experimental_directory(), row.conversation_id);
    await mkdir(directory, { recursive: true });
    const lines: string[] = [];
    const files = [...row.files];
    for (const [index, file] of files.entries()) {
      try {
        const path = join(directory, `${file.sha256.slice(0, 8)}-${file.name}`);
        await writeFile(path, await online().download(file));
        files[index] = { ...file, path };
        lines.push(path);
      } catch (error) {
        lines.push(`${file.name} (not downloaded: ${(error as Error).message})`);
      }
    }
    store.setFiles(row.id, files);
    return lines;
  }

  async function startNegotiator(row: ConversationRow, messages: PromptMessage[]): Promise<void> {
    const parent = row.parent_thread_id
      ? await bb.sdk.threads.get({ threadId: row.parent_thread_id })
      : null;
    const projectId = parent?.projectId ?? row.project_id;
    if (!projectId) throw new Error("The conversation has no project to work in");
    const opening = store.messages(row.id).find((m) => m.type === "start" && m.author === me);
    const thread = await bb.sdk.threads.spawn({
      projectId,
      title: `${nameOf(row.peer)}: ${row.topic}`,
      environment: parent?.environmentId
        ? { type: "reuse", environmentId: parent.environmentId }
        : { type: "project-default" },
      // The result reaches the parent through buzz_finish; single turns must not wake it.
      ...(parent ? { parentThreadId: parent.id, providerId: parent.providerId, parentNotifications: "off" } : {}),
      pluginMetadata: { conversationId: row.id },
      input: toInput(negotiatorPrompt({
        me: (await settings.get()).displayName,
        peer: nameOf(row.peer),
        topic: row.topic,
        rules: row.rules,
        notes: row.notes,
        opening: opening?.text ?? null,
        messages,
      })),
    });
    store.update(row.id, { thread_id: thread.id });
  }

  /** Hands everything new in one conversation to this bb's side. */
  async function deliver(id: string): Promise<void> {
    const row = existing(id);
    const fresh = store.messages(id).filter((m) => !m.handled);
    if (fresh.length === 0 || row.status === "invited" || row.status === "closed") return;
    const ending = fresh.find((m) => m.type === "done" || m.type === "stop");
    if (!ending && (await limitReached(row))) {
      store.update(id, { status: "paused" });
      return;
    }
    const messages: PromptMessage[] = [];
    for (const m of fresh) messages.push({ type: m.type, text: m.text, files: await fetchFiles(m) });

    if (ending) {
      const target = row.parent_thread_id ?? row.thread_id;
      const headline =
        ending.type === "done"
          ? `The Buzz conversation with ${nameOf(row.peer)} about "${row.topic}" is finished.`
          : `${nameOf(row.peer)} stopped the Buzz conversation about "${row.topic}".`;
      if (target) await send(target, [{ text: headline }, TELL_USER, ...fence(nameOf(row.peer), messages)]);
      store.update(id, { status: "closed" });
    } else if (row.thread_id) await send(row.thread_id, fence(nameOf(row.peer), messages));
    else await startNegotiator(row, messages);
    store.markHandled(fresh.map((m) => m.id));
  }

  const queues = new Map<string, Promise<void>>();
  /** One delivery at a time per conversation, so that messages keep their order. */
  function pump(id: string): Promise<void> {
    const next = (queues.get(id) ?? Promise.resolve())
      .then(() => deliver(id))
      .catch((error: unknown) => {
        connectionError = `A message could not be handed to the agent: ${(error as Error).message}`;
        bb.log.error(connectionError);
      })
      .finally(changed);
    queues.set(id, next);
    return next;
  }

  // ---- Receiving ----

  async function receive(channel: string, messages: Incoming[]): Promise<void> {
    if (!store.conversation(channel)) {
      const start = messages.find((m) => m.type === "start");
      // Without a start by someone else, this identity began the conversation in another bb.
      if (!start || start.author === me) return;
      const topic = (start.topic ?? "Conversation").slice(0, 200);
      store.addConversation({
        id: channel,
        peer: start.author,
        topic,
        direction: "in",
        status: "invited",
        rules: (await settings.get()).rules,
        notes: "",
        project_id: null,
        parent_thread_id: null,
        thread_id: null,
        sent: 0,
        created_at: start.createdAt,
      });
      bb.realtime.publish("invited", { peer: nameOf(start.author), topic });
    }
    for (const message of messages) {
      const row = existing(channel);
      if (message.author !== row.peer && message.author !== me) continue;
      if (!store.addMessage(channel, message, message.author === me)) continue;
      const ended = message.type === "stop" || message.type === "done";
      if (ended && row.status === "invited") {
        store.update(channel, { status: "closed" });
        store.markHandled(store.messages(channel).map((m) => m.id));
      }
    }
    await pump(channel);
  }

  let watched = new Set<string>();
  function watch(active: BuzzClient, channels: string[]): void {
    const added = channels.filter((channel) => !watched.has(channel));
    if (added.length === 0) return;
    for (const channel of added) watched.add(channel);
    active.watchMessages([...watched], (channel, messages) => void receive(channel, messages));
  }

  async function session(host: string, signal: AbortSignal): Promise<string> {
    const { secretKey } = await settings.get();
    const active = new BuzzClient(host, secretKey!);
    me = active.pubkey;
    client = active;
    connection = "connecting";
    changed();
    try {
      const { closed } = await active.connect(signal);
      connection = "online";
      connectionError = null;
      active.watchProfiles((pubkey, profile) => {
        profiles.set(pubkey, profile);
        changed();
      });
      active.watchMembers((next) => {
        members = next;
        changed();
      });
      watched = new Set();
      // The relay knows which conversations exist there; ones from another relay would be refused.
      active.watchInvitations((channels) =>
        watch(active, channels.filter((channel) => store.conversation(channel)?.status !== "closed")),
      );
      await active.publishProfile(await myProfile());
      for (const row of store.conversations()) void pump(row.id);
      changed();
      return await closed;
    } finally {
      active.close();
    }
  }

  bb.background.service("buzz", {
    async start(signal) {
      let failures = 0;
      while (!signal.aborted) {
        const host = await bb.storage.kv.get<string>("host");
        const pause = new Promise<void>((resolve) => {
          wake = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        if (!host) {
          await pause;
          continue;
        }
        try {
          connectionError = await session(host, signal);
          failures = 0;
        } catch (error) {
          connectionError = (error as Error).message;
        }
        connection = "offline";
        changed();
        const timer = setTimeout(() => wake(), RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
        await pause;
        clearTimeout(timer);
      }
    },
  });

  // ---- Sending ----

  async function uploadAll(paths: string[]) {
    const files = [];
    for (const path of paths) {
      if (!isAbsolute(path)) throw new Error(`Give an absolute path, not ${path}`);
      files.push(await online().upload(basename(path), new Uint8Array(await readFile(path))));
    }
    return files;
  }

  async function post(id: string, type: "say" | "done" | "stop", body: string, paths: string[] = []) {
    const sent = await online().post(id, { type, text: body, files: await uploadAll(paths) });
    store.addMessage(id, sent, true);
    changed();
  }

  /** The conversation a negotiator thread speaks in, if it may speak now. */
  async function speaking(threadId: string): Promise<ConversationRow> {
    const { conversationId } = await bb.sdk.threads.getPluginMetadata({ threadId });
    const row = existing(String(conversationId));
    if (row.status === "closed") throw new Error("This conversation is over. End your turn.");
    if (row.status === "paused")
      throw new Error("The owner paused this conversation. End your turn; you will be told when to go on.");
    return row;
  }

  const files = z.array(z.string()).max(10).default([]).describe("Absolute paths of files to attach");

  bb.agents.registerTool({
    name: "buzz_start",
    description:
      "Start a conversation between the user's agent and another person's agent over Buzz. Use it when the user asks to discuss, ask or settle something with someone by name. A separate agent then holds the conversation, and its outcome arrives here as a message.",
    parameters: z.object({
      to: z.string().min(1).describe("The person's name in Buzz"),
      topic: z.string().min(1).max(200),
      message: z
        .string().min(1).max(MAX_TEXT)
        .describe("The first message. The other side sees it, so include the context they need. Write it in the user's language"),
      notes: z
        .string().max(MAX_TEXT).default("")
        .describe("Private brief for the user's own negotiating agent: goals, limits, facts from this thread. Never sent"),
      files,
    }),
    presentation: { label: { pending: "Starting a Buzz conversation", completed: "Started a Buzz conversation" } },
    async execute({ to, topic, message, notes, files: paths }, { threadId, projectId }) {
      try {
        const people = members.filter((m) => m.pubkey !== me);
        const matches = people.filter((m) => nameOf(m.pubkey).toLowerCase() === to.trim().toLowerCase());
        if (matches.length !== 1) {
          const known = people.map((m) => nameOf(m.pubkey)).join(", ") || "nobody yet";
          throw new Error(`${matches.length === 0 ? "No one" : "More than one person"} is called ${to}. People in Buzz: ${known}`);
        }
        const peer = matches[0]!.pubkey;
        const active = online();
        const attached = await uploadAll(paths);
        const id = await active.createChannel(topic, peer);
        const opening = await active.post(id, { type: "start", topic, text: message, files: attached });
        store.addConversation({
          id, peer, topic, notes,
          direction: "out",
          status: "open",
          rules: (await settings.get()).rules,
          project_id: projectId,
          parent_thread_id: threadId,
          thread_id: null,
          sent: 0,
          created_at: Date.now(),
        });
        store.addMessage(id, opening, true);
        watch(active, [id]);
        changed();
        return text(`Sent to ${nameOf(peer)}, who first has to accept. Tell the user and end your turn; the outcome arrives here by itself.`);
      } catch (error) {
        return failure(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "buzz_say",
    description: "Send a message to the other person's agent in this Buzz conversation.",
    parameters: z.object({ message: z.string().min(1).max(MAX_TEXT), files }),
    presentation: { label: { pending: "Sending to Buzz", completed: "Sent to Buzz" } },
    async execute({ message, files: paths }, { threadId }) {
      try {
        const row = await speaking(threadId);
        if (await limitReached(row)) {
          store.update(row.id, { status: "paused" });
          changed();
          throw new Error("The message limit is reached and the owner has to extend it. End your turn; you will be told when to go on.");
        }
        await post(row.id, "say", message, paths);
        store.update(row.id, { sent: row.sent + 1 });
        return text("Sent. End your turn; the answer arrives as a new message.");
      } catch (error) {
        return failure(error);
      }
    },
  });

  bb.agents.registerTool({
    name: "buzz_finish",
    description: "End this Buzz conversation with its outcome. Both people receive the outcome.",
    parameters: z.object({
      outcome: z.string().min(1).max(MAX_TEXT).describe("What was agreed or found out, and what is left open"),
    }),
    presentation: { label: { pending: "Finishing the Buzz conversation", completed: "Finished the Buzz conversation" } },
    async execute({ outcome }, { threadId }) {
      try {
        const row = await speaking(threadId);
        await post(row.id, "done", outcome);
        store.update(row.id, { status: "closed" });
        changed();
        if (!row.parent_thread_id) return text("Finished. Tell the user the outcome.");
        await send(row.parent_thread_id, [
          { text: `The Buzz conversation with ${nameOf(row.peer)} about "${row.topic}" is finished.` },
          TELL_USER,
          { text: outcome },
        ]);
        return text("Finished, and the user has been told. End your turn.");
      } catch (error) {
        return failure(error);
      }
    },
  });

  bb.agents.configure(({ pluginMetadata }) => ({
    tools: typeof pluginMetadata.conversationId === "string" ? ["buzz_say", "buzz_finish"] : ["buzz_start"],
    skills: [],
  }));

  // ---- The app ----

  const view = (row: ConversationRow): Conversation => {
    const { count, updatedAt } = store.activity(row.id);
    return {
      id: row.id,
      peer: { pubkey: row.peer, name: nameOf(row.peer) },
      topic: row.topic,
      direction: row.direction,
      status: row.status,
      threadId: row.thread_id,
      parentThreadId: row.parent_thread_id,
      messageCount: count,
      updatedAt: updatedAt ?? row.created_at,
    };
  };

  bb.rpc.register(rpcContract, {
    async state() {
      const { displayName, rules } = await settings.get();
      const role = members.find((m) => m.pubkey === me)?.role;
      return {
        host: (await bb.storage.kv.get<string>("host")) ?? null,
        connection,
        error: connectionError,
        me: { pubkey: me, name: displayName },
        canInvite: role === "owner" || role === "admin",
        people: members
          .filter((m) => m.pubkey !== me)
          .map((m) => ({ pubkey: m.pubkey, name: nameOf(m.pubkey) })),
        conversations: store.conversations().map(view),
        rules,
        pictures: Object.fromEntries(
          [...profiles].flatMap(([pubkey, { picture }]) => (picture ? [[pubkey, picture]] : [])),
        ),
      };
    },
    async setPicture({ picture }) {
      if (picture !== null && !parsePicture(picture)) throw new Error("This picture cannot be used");
      const active = online();
      if (picture) await bb.storage.kv.set("picture", picture);
      else await bb.storage.kv.delete("picture");
      await active.publishProfile(await myProfile());
      return { ok: true as const };
    },
    messages({ id }) {
      return {
        messages: store.messages(id).map((m) => ({
          id: m.id,
          mine: m.author === me,
          type: m.type,
          text: m.text,
          files: m.files.map((f) => ({ name: f.name, size: f.size, downloadable: f.path !== undefined })),
          createdAt: m.created_at,
        })),
      };
    },
    async join({ invite, name }) {
      const { host, code } = parseInvite(invite);
      const { secretKey } = await settings.get();
      if (code) await new BuzzClient(host, secretKey!).claimInvite(code);
      await settings.experimental_set({ displayName: name });
      await bb.storage.kv.set("host", host);
      reconnect();
      return { ok: true as const };
    },
    async invite() {
      return { url: await online().createInvite() };
    },
    async accept({ id, projectId, rules }) {
      const row = existing(id);
      if (row.status !== "invited") throw new Error("This conversation is no longer waiting for an answer");
      online();
      store.update(id, { status: "open", project_id: projectId, rules });
      await pump(id);
      const { thread_id } = existing(id);
      if (!thread_id) {
        store.update(id, { status: "invited" });
        throw new Error(connectionError ?? "The agent could not be started");
      }
      return { threadId: thread_id };
    },
    async stop({ id }) {
      const row = existing(id);
      if (row.status === "closed") return { ok: true as const };
      await post(id, "stop", row.status === "invited" ? "Declined." : "Stopped by the user.");
      store.update(id, { status: "closed" });
      store.markHandled(store.messages(id).map((m) => m.id));
      if (row.thread_id) await bb.sdk.threads.stop({ threadId: row.thread_id });
      changed();
      return { ok: true as const };
    },
    async resume({ id }) {
      const row = existing(id);
      if (row.status !== "paused") throw new Error("This conversation is not paused");
      store.update(id, { status: "open", sent: 0 });
      const waiting = store.messages(id).some((m) => !m.handled);
      if (waiting) await pump(id);
      else if (row.thread_id) await send(row.thread_id, [{ text: "The owner lets you go on. Continue the conversation." }]);
      changed();
      return { ok: true as const };
    },
  });

  bb.http.route("GET", "/file", (context) => {
    const file = store.message(context.req.query("message") ?? "")?.files[Number(context.req.query("index"))];
    if (!file?.path) return context.text("Not found", 404);
    return new Response(Readable.toWeb(createReadStream(file.path)) as ReadableStream, {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "x-content-type-options": "nosniff",
      },
    });
  });
}
