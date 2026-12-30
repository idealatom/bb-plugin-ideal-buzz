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
import { DEFAULT_RULES, REPORTING, conversationPrompt, heading, type PromptMessage } from "./prompts.js";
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
      description: "How your agent handles Buzz requests. You can adjust these rules when accepting an invitation.",
      experimental_multiline: true,
      default: DEFAULT_RULES,
    },
    messageLimit: {
      type: "number",
      label: "Messages before a pause",
      description: "After this many updates, Buzz pauses sharing until you resume it. 0 means no limit.",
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

  const changed = () => bb.rpc.experimental_invalidate(["buzz"]);
  const nameOf = (pubkey: string) => profiles.get(pubkey)?.name ?? `${pubkey.slice(0, 8)}…`;
  const online = () => {
    if (!client || connection !== "online") throw new Error("Buzz is not connected right now");
    return client;
  };
  const myProfile = async (): Promise<Profile> => ({
    name: (await settings.get()).displayName,
    picture: (await bb.storage.kv.get<string>("picture")) ?? null,
  });
  const rulesFor = async (pubkey: string) => store.person(pubkey).rules ?? (await settings.get()).rules;
  const existing = (id: string) => {
    const row = store.conversation(id);
    if (!row) throw new Error("There is no such conversation");
    return row;
  };
  const reconnect = () => {
    client?.close();
    wake();
  };
  settings.onChange((next, previous) => {
    if (next.displayName !== previous.displayName || next.secretKey !== previous.secretKey) reconnect();
  });

  // ---- Talking to threads ----

  const notify = (id: string, message: string) => bb.realtime.publish("notice", { id, message });

  /** Saves attached files where the agent can open them and returns lines that name them. */
  async function fetchFiles(row: MessageRow): Promise<string[]> {
    if (!row.files.length) return [];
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

  async function incomingInput(row: ConversationRow, batch: MessageRow[]) {
    const messages: PromptMessage[] = [];
    for (const m of batch) messages.push({ type: m.type, text: m.text, files: await fetchFiles(m) });
    const peer = nameOf(row.peer);
    const part = (text: string) => ({ type: "text" as const, text, mentions: [] });
    return [
      { ...part(conversationPrompt(row.id, peer, row.topic, row.rules, messages)), visibility: "agent-only" as const },
      part(heading(peer, batch.map((m) => m.id))),
    ];
  }

  // A peer can add work to the local thread, never steer its current turn or control its lifetime.
  async function deliver(id: string) {
    const row = existing(id);
    if (!row.work_thread_id || row.status === "closed" || row.status === "invited") return;
    const fresh = store.messages(id, true);
    if (!fresh.length) return;
    const ended = fresh.some((m) => m.type === "stop");
    if (row.status === "paused" && !ended) return;
    await bb.sdk.threads.send({
      threadId: row.work_thread_id,
      mode: "queue-if-active",
      input: await incomingInput(row, fresh),
    });
    store.markHandled(fresh.map((m) => m.id));
    if (ended) store.update(id, { status: "closed" });
  }

  const queues = new Map<string, Promise<unknown>>();
  /** Serialize by conversation, or by thread and peer before a channel exists. */
  async function inOrder<T>(id: string, step: () => Promise<T>): Promise<T> {
    const next = (queues.get(id) ?? Promise.resolve()).then(step, step);
    queues.set(id, next);
    try {
      return await next;
    } finally {
      if (queues.get(id) === next) queues.delete(id);
      changed();
    }
  }
  function report(error: unknown) {
    connectionError = error instanceof Error ? error.message : String(error);
    bb.log.error(connectionError);
    changed();
  }

  /** Accepts an invitation. The caller holds the conversation's queue. */
  async function openThread(id: string, projectId: string, rules: string): Promise<string> {
    const row = existing(id);
    if (row.status !== "invited") throw new Error("This invitation is no longer pending.");
    online();
    const incoming = store.messages(id).filter((m) => m.author === row.peer);
    const thread = await bb.sdk.threads.spawn({
      projectId,
      title: `${nameOf(row.peer)}: ${row.topic}`,
      environment: { type: "project-default" },
      visibility: "visible",
      input: await incomingInput({ ...row, rules }, incoming),
    });
    store.update(id, {
      status: "open", work_thread_id: thread.id, rules, sent: 0,
      plain_since: Math.floor(Date.now() / 1000) * 1000,
    });
    store.markHandled(incoming.map((m) => m.id));
    return thread.id;
  }

  /** A new invitation waits for the user, unless they let this person's ones in. */
  async function announce(id: string): Promise<void> {
    const { status, peer, topic } = existing(id);
    if (status !== "invited") return;
    const { auto_accept, project_id } = store.person(peer);
    if (!auto_accept || !project_id) return notify(id, `${nameOf(peer)} invited you to discuss ${topic}`);
    try {
      await openThread(id, project_id, await rulesFor(peer));
      notify(id, `${nameOf(peer)} started a conversation: ${topic}`);
    } catch (error) {
      notify(id, `${nameOf(peer)} invited you to discuss ${topic}. It could not be accepted automatically: ${(error as Error).message}`);
    }
  }

  // ---- Receiving ----

  async function receive(channel: string, messages: Incoming[]): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(channel)) throw new Error("Invalid Buzz conversation ID");
    const isNew = !store.conversation(channel);
    if (isNew) {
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
        rules: await rulesFor(start.author),
        work_thread_id: null,
        plain_since: null,
        sent: 0,
        created_at: start.createdAt,
      });
    }
    for (const message of messages) {
      const row = existing(channel);
      if (row.status === "closed") break;
      if (message.author !== row.peer && message.author !== me) continue;
      // The relay replays history. Only accept ordinary chat from the linked peer since consent.
      if (message.plain && (
        message.author !== row.peer || !row.work_thread_id || row.plain_since === null ||
        message.createdAt < row.plain_since || (row.status !== "open" && row.status !== "paused")
      )) continue;
      if (!store.addMessage(channel, message, message.author === me)) continue;
      if (message.type !== "stop") continue;
      if (row.status === "invited") {
        store.update(channel, { status: "closed" });
        store.markHandled(store.messages(channel).map((m) => m.id));
      }
      break;
    }
    if (isNew) await announce(channel);
    await deliver(channel);
  }

  let watched = new Set<string>();
  function watch(active: BuzzClient, channels: string[]): void {
    const added = channels.filter((channel) => !watched.has(channel));
    if (added.length === 0) return;
    for (const channel of added) watched.add(channel);
    active.watchMessages([...watched], (channel, messages) => {
      void inOrder(channel, () => receive(channel, messages)).catch(report);
    });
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
      for (const row of store.conversations()) {
        if (row.status === "open" || row.status === "paused")
          void inOrder(row.id, () => deliver(row.id)).catch(report);
      }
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

  // Nothing is sent on thread.idle. Every outgoing message carries its own files.
  const message = z.string().trim().min(1).max(MAX_TEXT).describe("Text or Markdown for the peer. Share only the relevant details.");
  const files = z.array(z.string().min(1)).max(10).default([]).describe("Absolute paths of approved files");

  async function uploadAll(active: BuzzClient, paths: string[]) {
    const attached = [];
    for (const path of paths) {
      if (!isAbsolute(path)) throw new Error(`Give an absolute path, not ${path}`);
      attached.push(await active.upload(basename(path), new Uint8Array(await readFile(path))));
    }
    return attached;
  }

  async function prepareSend(threadId: string) {
    const interactions = await bb.sdk.threads.interactions.list({ threadId });
    if (interactions.some((q) => q.status === "pending")) throw new Error("Wait for your user's answer.");
    // Anchor the receipt locally. Never copy the outgoing text back into the model's input.
    const [event] = await bb.sdk.threads.events.list({
      threadId, order: "desc", limit: 1, types: ["turn/started", "item/started"],
    });
    return event?.scope.kind === "turn" ? { turnId: event.scope.turnId, seq: event.seq } : undefined;
  }

  bb.agents.registerTool({
    name: "buzz_start",
    description:
      "Invite a person on Buzz. One conversation per person in this thread. Use buzz_send for further messages.",
    parameters: z.object({
      to: z.string().min(1).describe("The person's name in Buzz"),
      topic: z.string().min(1).max(200),
      message,
      files,
    }).strict(),
    presentation: { label: { pending: "Starting a Buzz conversation", completed: "Started a Buzz conversation" } },
    async execute({ to, topic, message, files: paths }, { threadId }) {
      const people = members.filter((m) => m.pubkey !== me);
      const matches = people.filter((m) => nameOf(m.pubkey).toLowerCase() === to.trim().toLowerCase());
      if (matches.length !== 1) {
        const known = people.map((m) => nameOf(m.pubkey)).join(", ") || "nobody yet";
        return failure(`${matches.length === 0 ? "No one" : "More than one person"} is called ${to}. People in Buzz: ${known}`);
      }
      const peer = matches[0]!.pubkey;
      return inOrder(`start:${threadId}:${peer}`, async () => {
        const anchor = await prepareSend(threadId);
        const linked = store.linkedConversation(threadId, peer);
        if (linked) {
          const action = linked.status === "paused" ? "Wait for your user to resume it." : "Use buzz_send to continue.";
          throw new Error(`Already linked to ${nameOf(peer)} in conversation ${linked.id}. Nothing sent. ${action}`);
        }
        const active = online();
        const attached = await uploadAll(active, paths);
        const id = await active.createChannel(topic, peer);
        const opening = await active.post(id, { type: "start", topic, text: message, files: attached });
        store.addConversation({
          id, peer, topic,
          direction: "out",
          status: "open",
          rules: await rulesFor(peer),
          work_thread_id: threadId,
          plain_since: opening.createdAt,
          sent: 0,
          created_at: Date.now(),
        });
        store.addMessage(id, opening, true, anchor);
        watch(active, [id]);
        return text(`Invited ${nameOf(peer)}. Conversation ${id}. Replies arrive here. Only buzz_send shares further messages and files. ${REPORTING}`);
      }).catch(failure);
    },
  });

  bb.agents.registerTool({
    name: "buzz_send",
    description: "Send a message or files to the other agent in a linked Buzz conversation. Ordinary thread replies are private. Ask your user here if unsure.",
    parameters: z.object({
      conversation: z.string().min(1).describe("Conversation ID from buzz_start or the incoming Buzz message"),
      message,
      files,
    }).strict(),
    presentation: { label: { pending: "Sending a Buzz update", completed: "Sent a Buzz update" } },
    async execute({ conversation: id, message, files: paths }, { threadId }) {
      return inOrder(id, async () => {
        const row = existing(id);
        if (row.work_thread_id !== threadId) throw new Error("This conversation belongs to another thread.");
        if (row.status !== "open") throw new Error(`This conversation is ${row.status}.`);
        const anchor = await prepareSend(threadId);
        const active = online();
        const attached = await uploadAll(active, paths);
        const sent = await active.post(id, { type: "say", text: message, files: attached });
        store.addMessage(id, sent, true, anchor);
        const count = row.sent + 1;
        const { messageLimit } = await settings.get();
        const paused = messageLimit > 0 && count >= messageLimit;
        store.update(id, { sent: count, status: paused ? "paused" : "open" });
        return text(paused ? "Sent. Sharing is paused until your user resumes it." : "Sent.");
      }).catch(failure);
    },
  });

  // ---- The app ----

  function view(row: ConversationRow): Conversation {
    const { count, updatedAt } = store.activity(row.id);
    return {
      id: row.id,
      peer: { pubkey: row.peer, name: nameOf(row.peer) },
      topic: row.topic,
      rules: row.rules,
      direction: row.direction,
      status: row.status,
      threadId: row.work_thread_id,
      messageCount: count,
      updatedAt: updatedAt ?? row.created_at,
    };
  }

  bb.rpc.register(rpcContract, {
    async state() {
      const { displayName, rules } = await settings.get();
      const rows = store.conversations();
      const role = members.find((m) => m.pubkey === me)?.role;
      return {
        host: (await bb.storage.kv.get<string>("host")) ?? null,
        connection,
        error: connectionError,
        me: { pubkey: me, name: displayName },
        canInvite: role === "owner" || role === "admin",
        people: members
          .filter((m) => m.pubkey !== me)
          .map(({ pubkey }) => {
            const person = store.person(pubkey);
            return {
              pubkey,
              name: nameOf(pubkey),
              projectId: person.project_id,
              rules: person.rules ?? rules,
              autoAccept: person.auto_accept === 1,
            };
          }),
        conversations: rows.map(view),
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
    threadMessages({ threadId }) {
      return store.threadMessages(threadId, me);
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
      return inOrder(id, async () => ({ threadId: await openThread(id, projectId, rules) }));
    },
    async setPerson({ pubkey, projectId, rules, autoAccept }) {
      if (autoAccept && !projectId) throw new Error("Choose a project first.");
      const common = (await settings.get()).rules;
      store.setPerson({
        pubkey,
        project_id: projectId,
        rules: rules === common ? null : rules,
        auto_accept: autoAccept ? 1 : 0,
      });
      changed();
      return { ok: true as const };
    },
    async setRules({ id, rules }) {
      return inOrder(id, async () => {
        const { status } = existing(id);
        if (status !== "open" && status !== "paused") throw new Error("This conversation is not active.");
        store.update(id, { rules });
        return { ok: true as const };
      });
    },
    async stop({ id }) {
      return inOrder(id, async () => {
        const row = existing(id);
        if (row.status !== "closed") {
          const sent = await online().post(id, {
            type: "stop",
            text: row.status === "invited" ? "Declined." : "Disconnected by the user.",
          });
          store.addMessage(id, sent, true);
          store.markHandled(store.messages(id, true).map((m) => m.id));
          store.update(id, { status: "closed" });
        }
        return { ok: true as const };
      });
    },
    async resume({ id }) {
      return inOrder(id, async () => {
        if (existing(id).status !== "paused") throw new Error("This conversation is not paused.");
        store.update(id, { status: "open", sent: 0 });
        await deliver(id);
        return { ok: true as const };
      });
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
