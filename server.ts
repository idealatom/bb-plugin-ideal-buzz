import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { userInfo } from "node:os";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { BuzzClient, STEP, parseInvite, parsePicture, type Incoming, type Member, type Profile, type RemoteFile, type Report } from "./buzz.js";
import { rpcContract, terms, type Conversation, type DefaultTerms } from "./contract.js";
import { RecentPeers } from "./presence.js";
import { DEFAULT_RULES, REPORTING, conversationPrompt, heading, stopLabel, stopText, type PromptMessage } from "./prompts.js";
import { Store, shared, type ConversationRow, type MessageRow, type StoredFile } from "./store.js";

export { rpcContract };

const MAX_TEXT = 40_000;
const RETRY_MS = [1_000, 3_000, 10_000, 30_000];

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const failure = (error: unknown) => ({
  ...text(error instanceof Error ? error.message : String(error)),
  isError: true,
});

/** The place in the thread that a message was sent from. */
type Anchor = { turnId: string; seq: number } | undefined;

const defaultTerms = ({ rules, messageLimit }: DefaultTerms): DefaultTerms => ({ rules, messageLimit });

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    messagesInThread: {
      type: "boolean",
      label: "Show messages in the thread",
      description: "The first lines of each Buzz message, between your agent's replies. The side panel has all of them either way.",
      default: true,
    },
    sharePresence: {
      type: "boolean",
      label: "Share client activity",
      description: "Every 30 seconds, let the active server and other members see that this client is connected. This also works outside private conversations.",
      default: true,
    },
    rules: {
      type: "string",
      label: "Rules for your agent",
      description: "For everyone whose rules you have not changed on the Buzz page. Each new conversation gets its own copy.",
      experimental_multiline: true,
      experimental_schema: terms.shape.rules,
      default: DEFAULT_RULES,
    },
    messageLimit: {
      type: "number",
      label: "Pause after",
      description: "After that many messages from your agent without a word from you, the next answer waits until you click Continue or write to your agent. 0 means no limit. For everyone you have not set it for on the Buzz page.",
      experimental_schema: terms.shape.messageLimit,
      default: 10,
    },
    secretKey: {
      type: "string",
      label: "Identity key",
      description: "Created automatically. Whoever has it can write as you. Use the same key in another bb to be the same person there.",
      secret: true,
    },
  });
  const saved = await settings.get();
  if (!saved.secretKey)
    await settings.experimental_set({ secretKey: randomBytes(32).toString("hex") });

  const store = new Store(bb.storage, defaultTerms(saved));
  // One server is active: connected and shown. The others keep their conversations until it is their turn.
  let host = (await bb.storage.kv.get<string>("host")) ?? null;
  let servers = (await bb.storage.kv.get<string[]>("servers")) ?? (host ? [host] : []);
  if (host) store.adoptConversations(host);
  let members: Member[] = [];
  let sharePresence = saved.sharePresence;
  let recent: RecentPeers | null = null;
  let client: BuzzClient | null = null;
  let connection: "offline" | "connecting" | "online" = "offline";
  let connectionError: string | null = null;
  // Remembered, so that the user's own messages are known as theirs without a connection too.
  let me = (await bb.storage.kv.get<string>("me")) ?? "";
  let wake = () => {};
  /** Counts the choices of a server. What a connection made for an earlier choice reports no longer matters. */
  let choice = 0;
  let onSignIn: ((error: Error | null) => void) | null = null;
  const switched = new Error("Another server was chosen meanwhile");

  const changed = () => bb.rpc.experimental_invalidate(["buzz"]);
  const nameOf = (pubkey: string, on = host) => store.profile(on, pubkey)?.name ?? `${pubkey.slice(0, 8)}…`;
  const online = () => {
    if (!client || connection !== "online") throw new Error("Buzz is not connected right now");
    return client;
  };
  /** Past messages count for what may be sent, so a new connection, maybe to another server, starts all over. */
  const unchanged = (active: BuzzClient) => {
    if (online() !== active) throw new Error("Buzz has a new connection by now. Nothing sent.");
  };
  /** The connection to the server a conversation runs on. */
  const connectionOf = (row: ConversationRow) => {
    if (row.host !== host)
      throw new Error(`This conversation runs on ${row.host}, and Buzz is connected to ${host ?? "no server"}. Your user can switch the server in Buzz.`);
    return online();
  };
  /** The user's name and picture, the same on every server. The first one joined may know them already. */
  let mine = (await bb.storage.kv.get<Profile>("profile")) ?? null;
  const myProfile = (): Profile => mine ?? { name: userInfo().username, picture: null };
  async function saveProfile(profile: Profile): Promise<void> {
    await bb.storage.kv.set("profile", profile);
    mine = profile;
    changed();
  }
  async function changeProfile(change: Partial<Profile>): Promise<void> {
    await saveProfile({ ...myProfile(), ...change });
    // Without a connection it goes out with the next one.
    if (connection === "online") await online().publishProfile(myProfile());
  }
  const existing = (id: string) => {
    const row = store.conversation(id);
    if (!row) throw new Error("There is no such conversation");
    return row;
  };
  const reconnect = () => {
    client?.close();
    wake();
  };
  /** Remembers the servers and connects to the active one. `signedIn` hears once whether that worked. */
  async function setServers(next: string[], active: string | null, signedIn: typeof onSignIn = null): Promise<void> {
    await bb.storage.kv.set("servers", next);
    if (active) await bb.storage.kv.set("host", active);
    else await bb.storage.kv.delete("host");
    servers = next;
    host = active;
    choice++;
    onSignIn?.(switched);
    onSignIn = signedIn;
    members = [];
    connection = "offline";
    connectionError = null;
    reconnect();
    changed();
  }
  settings.onChange((next, previous) => {
    sharePresence = next.sharePresence;
    if (next.secretKey !== previous.secretKey) reconnect();
    else if (sharePresence !== previous.sharePresence && connection === "online") client?.sharePresence(sharePresence);
    store.defaults = defaultTerms(next);
    changed();
  });

  // ---- Talking to threads ----

  /** A toast that leads to the conversation, and bb's system notification with its sound. A click on that opens the thread. */
  async function notify(id: string, title: string, body: string, threadId?: string): Promise<void> {
    bb.realtime.publish("notice", { id, title, body, status: existing(id).status });
    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: { title, body, ...(threadId && { threadId }) },
        outputSchema: z.object({ ok: z.literal(true) }),
      });
    } catch (error) {
      bb.log.warn(`No system notification: ${(error as Error).message}`);
    }
  }

  /** Calls the user to a thread where no turn of the agent ends, so that bb would not do it. */
  async function callUser(id: string, title: string, body: string, threadId: string): Promise<void> {
    await notify(id, title, body, threadId);
    // Unread, it stays so until they have seen it.
    await bb.sdk.threads.markUnread({ threadId }).finally(() => readBefore.delete(threadId));
  }

  /** Saves a file where the user and the agent can open it. */
  async function keep(id: string, file: RemoteFile, data: Uint8Array): Promise<StoredFile> {
    // A folder of its own keeps the name as it was, also next to another file with that name.
    const directory = join(await bb.storage.experimental_directory(), id, file.sha256.slice(0, 8));
    await mkdir(directory, { recursive: true });
    const path = join(directory, file.name);
    await writeFile(path, data);
    return { ...file, path };
  }

  /** Downloads the files that have no local copy and returns lines that name them all. */
  async function fetchFiles(row: ConversationRow, message: MessageRow): Promise<string[]> {
    if (!message.files.length) return [];
    const lines: string[] = [];
    const files = [...message.files];
    for (const [index, file] of files.entries()) {
      try {
        const kept = file.path ? file : await keep(row.id, file, await connectionOf(row).download(file));
        files[index] = kept;
        lines.push(kept.path!);
      } catch (error) {
        lines.push(`${file.name} (not downloaded: ${(error as Error).message})`);
      }
    }
    store.setFiles(message.id, files);
    return lines;
  }

  async function incomingInput(row: ConversationRow, batch: MessageRow[]) {
    const messages: PromptMessage[] = [];
    for (const m of batch) messages.push({ text: m.text, files: await fetchFiles(row, m) });
    const peer = nameOf(row.peer);
    const part = (text: string) => ({ type: "text" as const, text, mentions: [] });
    return [
      { ...part(conversationPrompt(row.id, peer, row.topic, row.rules, messages)), visibility: "agent-only" as const },
      part(heading(peer, batch.map((m) => m.id))),
    ];
  }

  /** How many messages the agent has sent since the user last wrote to it or clicked Continue. */
  async function sentAlone({ id, work_thread_id, continued_at }: ConversationRow & { work_thread_id: string }): Promise<number> {
    const requests = await bb.sdk.threads.events.list({ threadId: work_thread_id, order: "desc", types: ["client/turn/requested"] });
    // Plugins write in the user's name.
    const asked = requests.find((event) =>
      event.type === "client/turn/requested" && event.data.initiator === "user" && !event.data.originPluginId);
    return store.countSince(id, me, Math.max(continued_at, asked?.createdAt ?? 0));
  }

  // A peer can add work to the local thread, never steer its current turn or control its lifetime.
  async function deliver(id: string) {
    const row = existing(id);
    const { work_thread_id } = row;
    if (row.status === "closed") return;
    const fresh = store.messages(id, true);
    if (!fresh.length) return;
    // Keep any waiting messages in the transcript. Closing never releases them into a turn.
    const stop = fresh.find((m) => m.type === "stop");
    if (stop) {
      if (store.close(id)) await notify(id, stopLabel(nameOf(row.peer, row.host), stop.text), row.topic, work_thread_id ?? undefined);
      return;
    }
    if (!work_thread_id || row.status === "invited") return;
    const { messageLimit } = store.terms(row.peer);
    if (messageLimit > 0 && (await sentAlone({ ...row, work_thread_id })) >= messageLimit) {
      if (row.status === "paused") return;
      // Before the agent wakes up, or its turn would be paid for whether the user continues or not.
      store.update(id, { status: "paused" });
      return callUser(id, `Continue with ${nameOf(row.peer)}?`, `${row.topic}. Your agent has sent ${messageLimit} messages in a row.`, work_thread_id);
    }
    const sent = await bb.sdk.threads.send({
      threadId: work_thread_id,
      mode: "queue-if-active",
      input: await incomingInput(row, fresh),
    });
    const messages = fresh.map((m) => m.id);
    store.markHandled(messages);
    store.update(id, { status: "open" });
    if (sent.delivery === "queued") queued.set(sent.queuedMessage.id, { id, messages });
    else advance(id, messages, STEP.working);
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
  function fail(error: unknown) {
    connectionError = error instanceof Error ? error.message : String(error);
    bb.log.error(connectionError);
    changed();
  }

  // ---- How far messages got ----

  /** Received messages reached that step here. */
  function advance(id: string, messages: string[], step: number): void {
    store.advance(messages, step);
    changed();
    void report(id);
  }
  /** Tells the sender. What does not get through goes out with the next step or connection. */
  async function report(id: string): Promise<void> {
    const row = existing(id);
    if (row.status === "closed") return;
    await Promise.all(store.unreported(id, me).map(async (message) => {
      // Noted first, or a second call would send it again. The relay allows only so many events a minute.
      store.setReported(message.id, message.step);
      try {
        await connectionOf(row).report(id, message.id, message.step);
      } catch (error) {
        store.setReported(message.id, STEP.sent);
        bb.log.warn(`The sender does not know yet how far their message got: ${(error as Error).message}`);
      }
    }));
  }
  // Messages by the entry in bb's queue that brings them to a busy agent. It gets a turn of its own after the current one.
  const queued = new Map<string, { id: string; messages: string[] }>();
  function leaveQueue(entry: string, step: number): void {
    const batch = queued.get(entry);
    if (batch && queued.delete(entry)) advance(batch.id, batch.messages, step);
  }
  bb.events.on("message.dispatched", ({ entry }) => leaveQueue(entry.id, STEP.working));
  // The user took it out of the queue, so the agent never gets it.
  bb.events.on("message.cancelled", ({ entry }) => leaveQueue(entry.id, STEP.done));
  function agentStopped(threadId: string): void {
    const waiting = new Set([...queued.values()].flatMap(({ messages }) => messages));
    for (const { id, work_thread_id } of store.conversations()) {
      if (work_thread_id !== threadId) continue;
      const finished = store.unfinished(id, me).filter((message) => !waiting.has(message));
      if (finished.length > 0) advance(id, finished, STEP.done);
    }
  }
  bb.events.on("thread.idle", ({ thread }) => agentStopped(thread.id));
  bb.events.on("thread.failed", ({ thread }) => agentStopped(thread.id));

  // ---- Whose move it is ----

  // If the user wrote to the agent during a pause, the answer that waits may go on now.
  bb.events.on("thread.idle", ({ thread }) => {
    if (connection !== "online") return;
    for (const row of store.conversations())
      if (row.work_thread_id === thread.id && row.status === "paused" && row.host === host)
        void inOrder(row.id, () => deliver(row.id)).catch(fail);
  });

  // bb marks a thread unread after every turn. While the agents talk and the next move is the other
  // person's, that would call the user for nothing. Unread results from before the turn stay unread,
  // and so does the answer to anything the user wrote.
  const nextMove = new Map<string, "peer" | "user">();
  const readBefore = new Set<string>();
  /** One message that needs the user outweighs all others of the turn. */
  function setNextMove(threadId: string, who: "peer" | "user"): void {
    if (nextMove.get(threadId) !== "user") nextMove.set(threadId, who);
  }
  bb.events.on("thread.active", ({ thread }) => {
    nextMove.delete(thread.id);
    if ((thread.lastReadAt ?? 0) >= thread.latestAttentionAt) readBefore.add(thread.id);
    else readBefore.delete(thread.id);
  });
  bb.events.on("thread.idle", async ({ thread }) => {
    if (nextMove.get(thread.id) !== "peer" || !readBefore.has(thread.id) || !(await onlyBuzzAsked(thread.id))) return;
    await bb.sdk.threads.markRead({ threadId: thread.id });
    // A queued message may have started the next turn already, when this one still counted as unread.
    readBefore.add(thread.id);
  });
  /** Whether every message of the turn that just ended came from this plugin. */
  async function onlyBuzzAsked(threadId: string): Promise<boolean> {
    const events = await bb.sdk.threads.events.list({
      threadId, order: "desc", types: ["client/turn/requested", "turn/started", "turn/completed"],
    });
    const turnOf = ({ scope }: (typeof events)[number]) => (scope.kind === "turn" ? scope.turnId : null);
    // Codex records the turns of its subagents in the same thread; those start from a tool call.
    const own = new Set(events.flatMap((event) => (event.type === "turn/started" && !event.data.parentToolCallId ? [turnOf(event)] : [])));
    const isEnd = (event: (typeof events)[number]) => event.type === "turn/completed" && own.has(turnOf(event));
    // The next turn may have been requested already.
    const end = events.findIndex(isEnd);
    // bb lists the latest 100 events only. Without this turn among them, nobody knows who asked.
    if (end < 0) return false;
    const turn = events.slice(end + 1);
    const before = turn.findIndex(isEnd);
    const requests = turn.slice(0, before < 0 ? undefined : before).filter((event) => event.type === "client/turn/requested");
    return requests.length > 0 && requests.every((event) => event.data.originPluginId === bb.pluginId);
  }

  /** Accepts an invitation. The caller holds the conversation's queue. */
  async function openThread(id: string, projectId: string, rules: string): Promise<string> {
    const row = existing(id);
    if (row.status !== "invited") throw new Error("This invitation is no longer pending.");
    connectionOf(row);
    const incoming = store.messages(id).filter((m) => m.author === row.peer);
    const thread = await bb.sdk.threads.spawn({
      projectId,
      title: `${nameOf(row.peer)}: ${row.topic}`,
      environment: { type: "project-default" },
      visibility: "visible",
      input: await incomingInput({ ...row, rules }, incoming),
    });
    store.update(id, {
      status: "open", work_thread_id: thread.id, rules,
      plain_since: Math.floor(Date.now() / 1000) * 1000,
    });
    const messages = incoming.map((m) => m.id);
    store.markHandled(messages);
    advance(id, messages, STEP.working);
    return thread.id;
  }

  /** A new invitation waits for the user, unless they let this person's ones in. */
  async function announce(id: string): Promise<void> {
    const { status, peer, topic } = existing(id);
    if (status !== "invited") return;
    const { autoAccept, projectId, rules } = store.terms(peer);
    const invited = `${nameOf(peer)} invites you to a conversation`;
    if (!autoAccept || !projectId) return notify(id, invited, topic);
    let threadId: string;
    try {
      threadId = await openThread(id, projectId, rules);
    } catch (error) {
      return notify(id, invited, `${topic}. It could not be accepted automatically: ${(error as Error).message}`);
    }
    await callUser(id, `${nameOf(peer)} started a conversation`, topic, threadId);
  }

  // ---- Receiving ----

  /** Tells the other person that the conversation is over. */
  async function sendStop(row: ConversationRow): Promise<void> {
    const text = stopText(row.status === "invited");
    store.addMessage(row.id, await connectionOf(row).post(row.id, { type: "stop", text }), true);
  }
  const disconnect = (id: string) =>
    inOrder(id, async () => {
      const row = existing(id);
      if (row.status === "closed") return;
      await sendStop(row);
      store.close(id);
    });
  // Nobody reads such a thread any more, so the other side should not keep writing to it.
  // Without a connection to the conversation's server, `catchUp` does it later.
  for (const event of ["thread.archived", "thread.deleted"] as const)
    bb.events.on(event, async ({ thread }) => {
      for (const { id, work_thread_id } of store.conversations())
        if (work_thread_id === thread.id)
          await disconnect(id).catch((error: Error) => bb.log.warn(`Not disconnected yet: ${error.message}`));
    });

  /** After a break: delivers and reports what is still waiting, and disconnects threads that went away meanwhile. */
  async function catchUp(on: string): Promise<void> {
    const live = store.conversations().flatMap(({ id, host, status, work_thread_id: threadId }) =>
      host === on && threadId && (status === "open" || status === "paused") ? [{ id, threadId }] : []);
    const threads = await bb.sdk.threads.list({
      threadIds: [...new Set(live.map(({ threadId }) => threadId))], archived: false, includeHidden: true, limit: 200,
    });
    const present = new Set(threads.map((thread) => thread.id));
    // Their turns may have ended while nobody listened.
    for (const { id, status } of threads) if (status === "idle" || status === "error") agentStopped(id);
    for (const row of store.conversations()) if (row.host === on) void report(row.id);
    for (const { id, threadId } of live)
      void (present.has(threadId) ? inOrder(id, () => deliver(id)) : disconnect(id)).catch(fail);
  }

  // Invitations on their way, in case the relay's answer to one gets lost and only the invitation itself comes back.
  const starting = new Map<string, { row: Omit<ConversationRow, "hidden" | "continued_at">; anchor: Anchor }>();

  async function receive(from: string, channel: string, messages: Incoming[], reports: Report[]): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(channel)) throw new Error("Invalid Buzz conversation ID");
    const isNew = !store.conversation(channel);
    if (isNew) {
      const start = messages.find((m) => m.type === "start");
      const own = starting.get(channel);
      // Without a start by someone else, this identity began the conversation in another bb.
      if (!start || (start.author === me && !own)) return;
      const topic = (start.topic ?? "Conversation").slice(0, 200);
      store.addConversation(own?.row ?? {
        id: channel,
        host: from,
        peer: start.author,
        topic,
        direction: "in",
        status: "invited",
        rules: store.terms(start.author).rules,
        work_thread_id: null,
        plain_since: null,
        created_at: start.createdAt,
      });
    }
    for (const message of messages) {
      const row = existing(channel);
      if (row.status === "closed" || row.host !== from) break;
      if (message.author !== row.peer && message.author !== me) continue;
      // The relay replays history. Only accept ordinary chat from the linked peer since consent.
      if (message.plain && (
        message.author !== row.peer || !row.work_thread_id || row.plain_since === null ||
        message.createdAt < row.plain_since || (row.status !== "open" && row.status !== "paused")
      )) continue;
      const anchor = message.type === "start" ? starting.get(channel)?.anchor : undefined;
      if (!store.addMessage(channel, message, message.author === me, anchor)) continue;
      if (message.type !== "stop") continue;
      // No alert for our own echo or an invitation already withdrawn when first seen.
      if (message.author === me || isNew) store.close(channel);
      break;
    }
    for (const { message, author, step } of reports)
      if (author === existing(channel).peer && store.message(message)?.author === me) store.advance([message], step);
    try {
      if (isNew) await announce(channel);
      await deliver(channel);
    } finally {
      // Not before: a message that the agent gets at once needs one report, not two.
      void report(channel);
    }
  }

  let watched = new Set<string>();
  /** Settles once the past messages are in. */
  let replayed: Promise<unknown> = Promise.resolve();
  /** The connection to send on. Not before the past messages are in: the agent's last one may be among them, or a disconnect. */
  async function ready(): Promise<BuzzClient> {
    const active = online();
    await replayed;
    return active;
  }
  async function watch(from: string, active: BuzzClient, channels: string[]): Promise<void> {
    const added = channels.filter((channel) => !watched.has(channel));
    if (added.length === 0) return;
    for (const channel of added) watched.add(channel);
    await active.watchMessages([...watched], (channel, messages, reports) => {
      void inOrder(channel, () => receive(from, channel, messages, reports)).catch(fail);
    });
  }

  async function session(to: string, current: () => boolean, signal: AbortSignal): Promise<string> {
    const { secretKey } = await settings.get();
    const active = new BuzzClient(to, secretKey!);
    me = active.pubkey;
    client = active;
    connection = "connecting";
    changed();
    try {
      await bb.storage.kv.set("me", me);
      const { closed } = await active.connect(signal);
      const profilesLoaded = active.watchProfiles((pubkey, profile) => {
        store.setProfile(to, pubkey, profile);
        changed();
      });
      // A server may accept the key and then refuse to serve it.
      await Promise.race([profilesLoaded, closed.then((reason) => Promise.reject(new Error(reason)))]);
      const known = store.profile(to, me);
      if (!mine) {
        if (known) await saveProfile(known);
      } else if (known?.name !== mine.name || known.picture !== mine.picture) await active.publishProfile(mine);
      if (!current() || signal.aborted) throw switched;
      connection = "online";
      connectionError = null;
      onSignIn?.(null);
      onSignIn = null;
      const peers = new RecentPeers(() => bb.rpc.experimental_invalidate(["presence"]));
      recent = peers;
      void active.watchMembers((next) => {
        if (!current() || recent !== peers) return;
        members = next;
        peers.setMembers(next);
        changed();
      });
      active.watchPresence((pubkey, sentAt) => {
        if (current() && recent === peers) peers.heard(pubkey, sentAt);
      });
      active.sharePresence(sharePresence);
      watched = new Set();
      const history = Promise.race([closed, catchUp(to).catch(fail).then(() =>
        // The relay knows which conversations exist there; ones from another relay would be refused.
        active.watchInvitations((channels) =>
          watch(to, active, channels.filter((channel) => store.conversation(channel)?.status !== "closed")),
        ),
      )]);
      replayed = history.catch(() => {});
      await history;
      for (const message of store.withoutFiles(to))
        void inOrder(message.conversation_id, () => fetchFiles(existing(message.conversation_id), message)).catch(fail);
      changed();
      return await closed;
    } finally {
      recent?.close();
      recent = null;
      active.close();
    }
  }

  bb.background.service("buzz", {
    async start(signal) {
      let failures = 0;
      while (!signal.aborted) {
        const to = host;
        const started = choice;
        const current = () => started === choice;
        const pause = new Promise<void>((resolve) => {
          wake = resolve;
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        if (!to) {
          await pause;
          continue;
        }
        try {
          const reason = await session(to, current, signal);
          if (current()) connectionError = reason;
          failures = 0;
        } catch (error) {
          if (current()) {
            connectionError = (error as Error).message;
            onSignIn?.(error as Error);
            onSignIn = null;
          }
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

  const waitingFor = z.enum(["peer", "user"]).describe(
    'Who acts next. "user" if you end this turn with a question, a decision or a result for your user: their thread lights up. "peer" if they have nothing to do until the other side answers. The answer starts a new turn in this thread: finish what does not depend on it and end yours. Never sleep or poll for it.',
  );

  async function uploadAll(active: BuzzClient, paths: string[]) {
    const uploads = [];
    for (const path of paths) {
      if (!isAbsolute(path)) throw new Error(`Give an absolute path, not ${path}`);
      const data = new Uint8Array(await readFile(path));
      uploads.push({ file: await active.upload(basename(path), data), data });
    }
    return uploads;
  }
  const keepAll = (id: string, uploads: Awaited<ReturnType<typeof uploadAll>>) =>
    Promise.all(uploads.map(({ file, data }) => keep(id, file, data)));

  async function prepareSend(threadId: string): Promise<Anchor> {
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
      waiting_for: waitingFor,
    }).strict(),
    presentation: { label: { pending: "Starting a Buzz conversation", completed: "Started a Buzz conversation" } },
    async execute({ to, topic, message, files: paths, waiting_for }, { threadId }) {
      const active = await ready().catch(failure);
      if ("isError" in active) return active;
      const on = host;
      const people = members.filter((m) => m.pubkey !== me);
      const matches = people.filter((m) => nameOf(m.pubkey).toLowerCase() === to.trim().toLowerCase());
      if (matches.length !== 1) {
        const known = people.map((m) => nameOf(m.pubkey)).join(", ") || "nobody yet";
        return failure(`${matches.length === 0 ? "No one" : "More than one person"} is called ${to}. People in Buzz: ${known}`);
      }
      const peer = matches[0]!.pubkey;
      return inOrder(`start:${threadId}:${peer}`, async () => {
        const anchor = await prepareSend(threadId);
        unchanged(active);
        const linked = store.linkedConversation(threadId, peer, on!);
        if (linked) {
          throw new Error(`Already linked to ${nameOf(peer)} in conversation ${linked.id}. Nothing sent. Use buzz_send to continue.`);
        }
        const uploads = await uploadAll(active, paths);
        const id = await active.createChannel(topic, peer);
        const attached = await keepAll(id, uploads);
        // Watched first, so that the invitation coming back confirms it. A quick reply waits until it is stored.
        await inOrder(id, async () => {
          unchanged(active);
          void watch(on!, active, [id]);
          const row = {
            id, host: on, peer, topic,
            direction: "out" as const,
            status: "open" as const,
            rules: store.terms(peer).rules,
            work_thread_id: threadId,
            plain_since: Math.floor(Date.now() / 1000) * 1000,
            created_at: Date.now(),
          };
          starting.set(id, { row, anchor });
          const opening = await active.post(id, { type: "start", topic, text: message, files: attached });
          store.addConversation(row);
          store.addMessage(id, { ...opening, files: attached }, true, anchor);
          starting.delete(id);
        });
        setNextMove(threadId, waiting_for);
        return text(`Invited ${nameOf(peer)}. Conversation ${id}. A reply starts a new turn here. Only buzz_send shares further messages and files. ${REPORTING}`);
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
      waiting_for: waitingFor,
    }).strict(),
    presentation: { label: { pending: "Sending a Buzz update", completed: "Sent a Buzz update" } },
    async execute({ conversation: id, message, files: paths, waiting_for }, { threadId }) {
      return ready().then((active) => inOrder(id, async () => {
        const row = existing(id);
        if (row.work_thread_id !== threadId) throw new Error("This conversation belongs to another thread.");
        if (row.status !== "open" && row.status !== "paused") throw new Error(`This conversation is ${row.status}.`);
        const anchor = await prepareSend(threadId);
        connectionOf(row);
        unchanged(active);
        const attached = await keepAll(id, await uploadAll(active, paths));
        const sent = await active.post(id, { type: "say", text: message, files: attached });
        store.addMessage(id, { ...sent, files: attached }, true, anchor);
        setNextMove(threadId, waiting_for);
        return text("Sent.");
      })).catch(failure);
    },
  });

  // ---- The app ----

  function view(row: ConversationRow): Conversation {
    const { count, last } = store.activity(row.id);
    return {
      id: row.id,
      host: row.host,
      peer: { pubkey: row.peer, name: nameOf(row.peer, row.host) },
      topic: row.topic,
      rules: row.rules,
      direction: row.direction,
      status: row.status,
      hidden: row.hidden === 1,
      threadId: row.work_thread_id,
      progress: row.host === host && row.status === "open" ? store.progress(row.id, me) : null,
      messageCount: count,
      last: last && { mine: last.author === me, type: last.type, text: last.text },
      updatedAt: last?.created_at ?? row.created_at,
    };
  }

  bb.rpc.register(rpcContract, {
    async state() {
      const { name, picture } = myProfile();
      const role = members.find((m) => m.pubkey === me)?.role;
      const { primaryHostId } = await bb.sdk.system.config();
      return {
        machine: primaryHostId,
        servers,
        host,
        connection,
        recentPeers: connection === "online" ? recent?.keys() ?? [] : [],
        error: host && connectionError,
        me: { pubkey: me, name },
        canInvite: role === "owner" || role === "admin",
        people: members
          .filter((m) => m.pubkey !== me)
          .map(({ pubkey }) => ({ pubkey, name: nameOf(pubkey), ...store.terms(pubkey) })),
        conversations: store.conversations().map(view),
        pictures: { ...store.pictures(host, me), ...(picture && { [me]: picture }) },
      };
    },
    async setProfile(change) {
      if (change.picture && !parsePicture(change.picture)) throw new Error("This picture cannot be used");
      await changeProfile(change);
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
          files: m.files.map(shared),
          createdAt: m.created_at,
        })),
      };
    },
    async join({ invite, name }) {
      const { host: joined, code } = parseInvite(invite);
      const { secretKey } = await settings.get();
      if (code) await new BuzzClient(joined, secretKey!).claimInvite(code);
      const [others, before] = [servers, host];
      try {
        await new Promise<void>((resolve, reject) => {
          const signedIn: typeof onSignIn = (error) => (error ? reject(error) : resolve());
          setServers([...new Set([...others, joined])], joined, signedIn).catch(reject);
        });
      } catch (error) {
        // The server from before is active again, unless the user has just chosen one.
        if (error !== switched) await setServers(others, before);
        throw error;
      }
      if (name) await changeProfile({ name });
      return { ok: true as const };
    },
    async activate({ host: next }) {
      if (!servers.includes(next)) throw new Error("Join this server first.");
      if (next !== host) await setServers(servers, next);
      return { ok: true as const };
    },
    async leave({ host: left }) {
      for (const { id, host, status } of store.conversations()) {
        if (host !== left || status === "closed") continue;
        await inOrder(id, async () => {
          await sendStop(existing(id)).catch((error: Error) => bb.log.warn(`Left without telling the other person: ${error.message}`));
          store.close(id);
        });
      }
      const rest = servers.filter((server) => server !== left);
      await setServers(rest, left === host ? (rest[0] ?? null) : host);
      return { ok: true as const };
    },
    async invite() {
      return { url: await online().createInvite() };
    },
    async accept({ id, projectId, rules }) {
      return inOrder(id, async () => ({ threadId: await openThread(id, projectId, rules) }));
    },
    async setPerson({ pubkey, change }) {
      const terms = { ...store.terms(pubkey), ...change };
      if (change.autoAccept && !terms.projectId) throw new Error("Choose a project first.");
      store.setTerms(pubkey, { ...change, ...(terms.projectId === null && { autoAccept: false }) });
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
      await disconnect(id);
      return { ok: true as const };
    },
    async clear({ ids }) {
      for (const id of ids) if (existing(id).status === "closed") store.update(id, { hidden: 1 });
      changed();
      return { ok: true as const };
    },
    async resume({ id }) {
      return inOrder(id, async () => {
        const row = existing(id);
        if (row.status !== "paused") throw new Error("This conversation is not paused.");
        connectionOf(row);
        store.update(id, { continued_at: Date.now() });
        await deliver(id);
        return { ok: true as const };
      });
    },
  });
}
