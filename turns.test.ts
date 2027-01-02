// How a conversation moves between the relay and the agent's thread. The relay is a fake.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, onTestFinished, vi } from "vitest";
import type { BuzzState, Conversation, Message, Terms } from "./contract.js";
import { DEFAULT_RULES } from "./prompts.js";
import plugin from "./server.js";

const relay = vi.hoisted(() => ({
  count: 0,
  posted: [] as { type: string; text: string; files?: unknown[] }[],
  postedTo: [] as string[],
  channel: "",
  watched: [] as string[],
  /** Comes in while the invitation is still being sent, if its channel is watched by then. */
  quickReply: null as unknown,
  /** Downloads fail. */
  lost: false,
  uploaded: [] as string[],
  online: true,
  /** The relay stores messages, but its answers get lost. */
  silent: false,
  refused: "",
  /** Servers that let the user sign in and then hang up. */
  hangsUp: "",
  /** Servers that never get as far as the profiles. */
  stuck: "",
  /** Until these settle, the relay does not list past conversations or confirm a profile. */
  history: null as Promise<void> | null,
  publishing: null as Promise<void> | null,
  /** Messages that the relay has besides the invitation. */
  past: [] as unknown[],
  /** What each server keeps about this user. */
  profiles: {} as Record<string, { name: string; picture: string | null }>,
  deliver: (_messages: unknown[], _reports?: unknown[]) => {},
  deliverTo: (_channel: string, _messages: unknown[]) => {},
  /** What the other side heard about its messages: the message's text or id, and the step. */
  reported: [] as [string, number][],
  /** Reports get lost. */
  deaf: false,
}));
const incoming = (author: string, type: string, text: string) =>
  ({ id: `m${++relay.count}`, author, type, text, topic: "Topic", files: [], createdAt: Date.now() });

vi.mock("./buzz.js", async (original) => ({
  ...(await original<typeof import("./buzz.js")>()),
  BuzzClient: class {
    pubkey = "me";
    constructor(private host: string) {}
    #close = (_reason: string) => {};
    async connect(signal: AbortSignal) {
      if (relay.refused === this.host) throw new Error("not a member");
      signal.addEventListener("abort", () => this.close(), { once: true });
      return { closed: new Promise<string>((resolve) => (this.#close = resolve)) };
    }
    close = () => this.#close("closed");
    async watchProfiles(on: (key: string, profile: { name: string }) => void) {
      if (relay.hangsUp === this.host) this.#close("restricted");
      if (relay.hangsUp === this.host || relay.stuck === this.host) await new Promise(() => {});
      if (relay.profiles[this.host]) on("me", relay.profiles[this.host]!);
      on("peter", { name: "Peter" });
      on("rustam", { name: "Rustam" });
    }
    watchMembers(on: (members: { pubkey: string }[]) => void) { on([{ pubkey: "peter" }, { pubkey: "rustam" }]); }
    async createChannel() { return `out${++relay.count}`; }
    async watchInvitations(on: (channels: string[]) => void | Promise<void>) {
      await relay.history;
      await on(["c1"]);
    }
    async report(_channel: string, message: string, step: number) {
      if (relay.deaf) throw new Error("connection lost");
      relay.reported.push([message, step]);
    }
    watchMessages(channels: string[], on: (channel: string, messages: unknown[], reports: unknown[]) => void) {
      relay.watched = channels;
      relay.deliver = (messages, reports = []) => on("c1", messages, reports);
      relay.deliverTo = (channel, messages) => on(channel, messages, []);
      relay.deliver([{ ...incoming("peter", "start", "Hi"), id: "opening" }, ...relay.past]);
    }
    async publishProfile(profile: { name: string; picture: string | null }) {
      await relay.publishing;
      relay.profiles[this.host] = profile;
    }
    async download() {
      if (relay.lost) throw new Error("connection lost");
      return Buffer.from("content");
    }
    async upload(name: string) {
      relay.uploaded.push(name);
      return { name, size: 1, sha256: "0", url: "u" };
    }
    async post(channel: string, message: { type: string; text: string; files?: unknown[] }) {
      if (!relay.online) throw new Error("offline");
      relay.posted.push(message);
      relay.postedTo.push(this.host);
      relay.channel = channel;
      if (relay.silent) throw new Error("no answer");
      if (relay.quickReply && relay.watched.includes(channel)) {
        relay.deliverTo(channel, [relay.quickReply]);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return { ...incoming("me", message.type, message.text), files: message.files ?? [] };
    }
  },
}));

async function conversation(terms: Partial<Terms> = {}) {
  relay.posted = [];
  relay.postedTo = [];
  relay.quickReply = null;
  relay.uploaded = [];
  relay.online = true;
  relay.refused = relay.hangsUp = relay.stuck = "";
  relay.silent = false;
  relay.lost = relay.deaf = false;
  relay.reported = [];
  relay.history = relay.publishing = null;
  relay.past = [];
  relay.profiles = { "buzz.example.com": { name: "Me on the relay", picture: null } };
  const pending: { status: string }[] = [];
  const spawn = vi.fn(async () => makeThreadResponse({ id: "work" }));
  const send = vi.fn(async () => ({ ok: true, delivery: "sent", messageSequence: null }));
  const markRead = vi.fn(async () => ({ ok: true }));
  const markUnread = vi.fn(async () => ({ ok: true }));
  /** Threads that are archived or deleted. */
  const gone = new Set<string>();
  const list = vi.fn(async ({ threadIds }: { threadIds: string[] }) =>
    threadIds.filter((id) => !gone.has(id)).map((id) => makeThreadResponse({ id })));
  /** Runs while a tool checks whether it may send. */
  const beforeSend = { run: async () => {} };
  /** The thread's latest turns, newest first, as bb records them. */
  let turns: { type: string; [key: string]: unknown }[] = [];
  const notified = vi.fn(async (_call: { input: { title: string; body: string; threadId?: string } }) => ({ ok: true }));
  const { bb, harness } = createFakePluginHost({
    pluginId: "ideal-buzz",
    settings: { secretKey: "1".repeat(64) },
    sdk: { system: { config: async () => ({ primaryHostId: "here" }) }, threads: {
      spawn, send, markRead, markUnread, list,
      interactions: { list: async () => (await beforeSend.run(), pending) },
      events: {
        list: async ({ types }: { types: string[] }) =>
          types.includes("client/turn/requested") ? turns.filter(({ type }) => types.includes(type)).slice(0, 100) : [{ seq: 7, scope: { kind: "turn", turnId: "t1" } }],
      },
    }, plugins: { callRpc: notified } } as any,
  });
  await bb.storage.kv.set("host", "buzz.example.com");
  await plugin(bb);
  const { behavior } = harness;
  const setPerson = (change: Partial<Terms>) => behavior.callRpc("setPerson", { pubkey: "peter", change });
  await setPerson(terms);
  let service = behavior.runService("buzz");
  onTestFinished(async () => {
    service.controller.abort();
    await service.done;
    await harness.lifecycle.dispose();
  });
  const id = "c1";
  const app = async () => (await behavior.callRpc("state", null)) as BuzzState;
  const state = async () => (await app()).conversations.find((conversation) => conversation.id === id)!;
  await vi.waitFor(async () => expect((await state())?.status).toBe("invited"));
  return {
    harness, app, state, pending, spawn, send, markRead, markUnread, gone, list, beforeSend, setPerson,
    call: (method: string, input: unknown) => behavior.callRpc(method, input),
    emit: (event: "thread.archived" | "thread.deleted" | "thread.failed", threadId = "work") =>
      behavior.emitThreadEvent(event, { thread: makeThreadResponse({ id: threadId }), ...(event === "thread.failed" && { error: "quota" }) } as any),
    dispatched: (id: string) => behavior.emitThreadEvent("message.dispatched", { entry: { id } } as any),
    cancelled: (id: string) => behavior.emitThreadEvent("message.cancelled", { entry: { id } } as any),
    notifications: () => notified.mock.calls.map(([{ input }]) => input),
    /** The status that each toast is about. It closes when the conversation leaves it. */
    toasts: () => harness.realtimeSignals.flatMap(({ channel, payload }) => (channel === "notice" ? [(payload as Conversation).status] : [])),
    accept: () => behavior.callRpc("accept", { id, projectId: "p", rules: "Only review" }),
    stop: () => behavior.callRpc("stop", { id }),
    setPaused: (paused: boolean) => behavior.callRpc("setPaused", { id, paused }),
    resume: () => behavior.callRpc("resume", { id }),
    setSettings: (values: Partial<Terms>) => behavior.setSettings(values),
    person: async () => (await app()).people.find((p) => p.pubkey === "peter")!,
    conversations: async () => (await app()).conversations,
    setRules: (rules: string) => behavior.callRpc("setRules", { id, rules }),
    threadMessages: (threadId = "work") => behavior.callRpc("threadMessages", { threadId }),
    start: (to: string, files: string[] = [], threadId = "work") =>
      behavior.callAgentTool("buzz_start", { to, topic: "New", message: "Invite", files, waiting_for: "peer" }, { threadId, projectId: "p" }),
    /** Who wrote the messages of the turn that ends next: this plugin or the user. A subagent has a turn within it. */
    asked: (...by: ("buzz" | "user" | "agent" | "subagent")[]) => {
      const turn = (turnId: string, inside: typeof turns, parentToolCallId?: string) => {
        const scope = { kind: "turn", turnId };
        return [{ type: "turn/completed", scope, data: {} }, ...inside, { type: "turn/started", scope, data: { parentToolCallId } }];
      };
      const inside = by.flatMap((who) => who === "subagent" ? turn("nested", [], "call") : [{
        type: "client/turn/requested", scope: { kind: "thread" }, createdAt: Date.now(),
        data: { initiator: who === "agent" ? "agent" : "user", ...(who === "buzz" && { originPluginId: "ideal-buzz" }) },
      }]);
      turns = [...turn("t2", inside), ...turn("t1", []), { type: "client/turn/requested", scope: { kind: "thread" }, createdAt: 0, data: { initiator: "user" } }];
    },
    /** bb starts a turn in the working thread; the user has or has not read what was there before. */
    active: (read: boolean) => behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "work", lastReadAt: read ? 20 : 5, latestAttentionAt: 10 }),
    }),
    idle: (lastAssistantText: string) => behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "work" }), lastAssistantText,
    }),
    share: (message: string, files: string[] = [], threadId = "work", waiting_for = "peer") =>
      behavior.callAgentTool("buzz_send", { conversation: id, message, files, waiting_for }, { threadId, projectId: "p" }),
    reconnect: async () => {
      service.controller.abort();
      await service.done;
      service = behavior.runService("buzz");
    },
  };
}

const file = fileURLToPath(import.meta.url);

it("only delivers standard chat from the linked peer after acceptance, once", async () => {
  const c = await conversation();
  const plain = (author: string, text: string) => ({ ...incoming(author, "say", text), plain: true, createdAt: Date.now() });
  const early = { ...plain("peter", "Before acceptance"), createdAt: Date.now() - 60_000 };
  relay.deliverTo("unknown", [plain("peter", "Uninvited")]);
  relay.deliver([early]);
  await c.accept();
  expect(JSON.stringify(c.spawn.mock.calls)).not.toContain("Before acceptance");
  expect(await c.harness.behavior.callRpc("state", null)).toMatchObject({ conversations: [{ id: "c1" }] });
  const reply = plain("peter", "Answer from Buzz CLI");
  relay.deliver([early, plain("other", "Unrelated"), plain("me", "Local chat"), reply, reply]);
  await vi.waitFor(() => expect(c.send).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(c.send.mock.calls)).toContain("Answer from Buzz CLI");
  expect((await c.state()).messageCount).toBe(2);
  relay.deliver([plain("peter", "stop")]);
  await c.stop();
  expect(c.send).toHaveBeenCalledTimes(2);
  relay.deliver([plain("peter", "Late")]);
  await c.stop();
  expect((await c.state()).messageCount).toBe(4);
  expect(c.send).toHaveBeenCalledTimes(2);
});

it("lists a thread's messages both ways, with the beginning of their text but no local paths or failed sends", async () => {
  const c = await conversation();
  await c.accept();
  await c.share(`Sent to Peter ${"x".repeat(1000)}`, [file]);
  await c.start("Rustam");
  relay.online = false;
  await c.share("Failed to post");
  const messages = await c.threadMessages();
  const history = (await c.call("messages", { id: "c1" }) as { messages: Message[] }).messages;
  expect(messages).toMatchObject([
    { id: "opening", conversationId: "c1", mine: false, type: "start", text: "Hi", createdAt: history[0]!.createdAt, turnId: null },
    { conversationId: "c1", mine: true, type: "say", createdAt: history[1]!.createdAt, files: [{ name: "turns.test.ts" }], turnId: "t1", afterSeq: 7 },
    { mine: true, type: "start", text: "Invite", turnId: "t1", afterSeq: 7 },
  ]);
  expect((messages as { text: string }[])[1]!.text).toHaveLength(600);
  for (const hidden of [file, "Failed to post"]) expect(JSON.stringify(messages)).not.toContain(hidden);
  expect(await c.threadMessages("elsewhere")).toEqual([]);
  expect(c.send).not.toHaveBeenCalled();
});

it("allows other peers and other threads but never duplicates a live link", async () => {
  const c = await conversation({ messageLimit: 1 });
  await c.accept();
  expect(await c.start("Peter", [file])).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("c1") }] });
  await c.share("one");
  relay.deliver([incoming("peter", "say", "Waits")]);
  await vi.waitFor(async () => expect((await c.state()).status).toBe("paused"));
  expect(await c.start("peter", [file])).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Already linked") }] });
  expect(relay.uploaded).toEqual([]);
  expect(await c.start("Rustam")).not.toHaveProperty("isError", true);
  expect(await c.start("Peter", [], "other")).not.toHaveProperty("isError", true);
  await c.stop();
  expect(await c.start("Peter")).not.toHaveProperty("isError", true);
  expect(relay.posted.map((m) => m.type)).toEqual(["say", "start", "start", "stop", "start"]);
});

it("only uploads and sends once on simultaneous invitations to one person", async () => {
  const c = await conversation();
  const [, duplicate] = await Promise.all([c.start("Rustam", [file]), c.start(" RUSTAM ", [file])]);
  expect(duplicate).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("buzz_send") }] });
  expect(relay.uploaded).toEqual(["turns.test.ts"]);
  expect(relay.posted).toMatchObject([{ type: "start" }]);
});

it("watches a new channel before inviting there and keeps a reply that comes at once", async () => {
  const c = await conversation();
  relay.quickReply = incoming("rustam", "say", "Quick reply");
  await c.start("Rustam");
  await vi.waitFor(() => expect(JSON.stringify(c.send.mock.calls)).toContain("Quick reply"));
});

it("offers the same two tools in ordinary working threads", async () => {
  const c = await conversation();
  const config = await c.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
  expect(config.tools.map((t) => t.name).sort()).toEqual(["buzz_send", "buzz_start"]);
  const send = config.tools.find((t) => t.name === "buzz_send")!;
  const schema = send.inputSchema as { properties: Record<string, unknown> };
  expect(Object.keys(schema.properties).sort()).toEqual(["conversation", "files", "message", "waiting_for"]);
  for (const tool of config.tools) {
    expect(tool.inputSchema).toMatchObject({ required: expect.arrayContaining(["waiting_for"]) });
  }
});

it.each([
  ["buzz_start", { to: "Rustam", topic: "Check" }],
  ["buzz_send", { conversation: "c1" }],
] as const)("explains how to correct %s before uploading a file or contacting the peer", async (name, args) => {
  const c = await conversation();
  await c.accept();
  const call = (extra: object) => c.harness.behavior.callAgentTool(name,
    { ...args, message: "Check it", files: [file], ...extra }, { threadId: "work", projectId: "p" });
  for (const extra of [{}, { waiting_for: "me" }]) {
    await expect(call(extra)).rejects.toThrow(/Nothing sent.*waiting_for.*"peer".*"user"/);
  }
  expect(relay.uploaded).toEqual([]);
  expect(relay.posted).toEqual([]);
  const result = await call({ waiting_for: "peer" });
  expect(result).toMatchObject({ content: [{ text: expect.stringContaining("one line") }] });
  expect(relay.uploaded).toHaveLength(1);
  expect(relay.posted).toHaveLength(1);
});

it("reserves the brief waiting reminder for turns that only need a peer response", async () => {
  const c = await conversation();
  await c.accept();
  const sent = { content: [{ text: "Sent." }] };
  expect(await c.share("Your decision", [], "work", "user")).toMatchObject(sent);
  expect(await c.share("More context")).toMatchObject(sent);
  await c.active(true);
  expect(JSON.stringify(await c.share("What's next?"))).toContain("Don't poll");
});

it("accepts once, opens a visible thread, and never publishes ordinary replies", async () => {
  const c = await conversation();
  expect(c.spawn).not.toHaveBeenCalled();
  const results = await Promise.allSettled([c.accept(), c.accept()]);
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  expect(c.spawn).toHaveBeenCalledTimes(1);
  expect(c.spawn).toHaveBeenCalledWith(expect.objectContaining({ visibility: "visible", projectId: "p" }));
  expect((await c.state()).threadId).toBe("work");
  await c.idle("Private plan");
  await c.share("Published result");
  await c.idle("Private summary");
  expect(relay.posted).toEqual([{ type: "say", text: "Published result", files: [] }]);
});

it("leaves a failed acceptance retryable", async () => {
  const c = await conversation();
  c.spawn.mockRejectedValueOnce(new Error("Project unavailable"));
  await expect(c.accept()).rejects.toThrow("Project unavailable");
  expect(await c.state()).toMatchObject({ status: "invited", threadId: null });
  await c.accept();
  expect((await c.state()).status).toBe("open");
});

it("queues only new peer messages and links the same threads across many private turns", async () => {
  const c = await conversation();
  await c.accept();
  const update = incoming("peter", "say", "Review v2");
  relay.deliver([update, incoming("stranger", "say", "Other conversation")]);
  relay.deliver([update]);
  await c.idle("Private feedback");
  await c.share("Checked");
  expect(c.send).toHaveBeenCalledTimes(1);
  expect(c.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "work", mode: "queue-if-active" }));
  const input = JSON.stringify(c.send.mock.calls);
  expect(input).toContain("Review v2");
  expect(input).toContain("Only review");
  expect(input).not.toContain("Other conversation");
  expect(input).not.toContain("Hi");
  expect((await c.state()).status).toBe("open");
});

it("shows only who wrote and which messages arrived, and gives their text to the agent", async () => {
  const c = await conversation({ messageLimit: 1 });
  await c.accept();
  await c.share("one");
  relay.deliver([
    { ...incoming("peter", "say", "First text"), id: "aaaaaaaa11" },
    { ...incoming("peter", "say", "Second text"), id: "bbbbbbbb22" },
  ]);
  await vi.waitFor(async () => expect((await c.state()).messageCount).toBe(4));
  await c.resume();
  const [{ input }] = c.send.mock.calls[0] as unknown as [{ input: { text: string; visibility?: string }[] }];
  expect(input.filter((part) => !part.visibility).map((part) => part.text)).toEqual(["Buzz · Peter #aaaaaaaa #bbbbbbbb"]);
  const hidden = input.filter((part) => part.visibility === "agent-only").map((part) => part.text).join();
  expect(hidden).toContain("First text");
  expect(hidden).toContain("Second text");
});

it("accepts a trusted person's new invitations in their project with their rules", async () => {
  const c = await conversation();
  await expect(c.setPerson({ autoAccept: true })).rejects.toThrow("Choose a project");
  await c.setPerson({ projectId: "docs", rules: "Read only", autoAccept: true });
  expect(await c.person()).toMatchObject({ projectId: "docs", rules: "Read only", autoAccept: true });
  expect(c.spawn).not.toHaveBeenCalled();
  relay.deliverTo("c2", [incoming("peter", "start", "Check the docs")]);
  relay.deliverTo("c3", [incoming("rustam", "start", "Not trusted")]);
  await vi.waitFor(async () => expect(await c.conversations()).toHaveLength(3));
  expect(c.spawn).toHaveBeenCalledTimes(1);
  expect(c.spawn).toHaveBeenCalledWith(expect.objectContaining({ projectId: "docs", visibility: "visible" }));
  const input = JSON.stringify(c.spawn.mock.calls);
  expect(input).toContain("Check the docs");
  expect(input).toContain("Read only");
  const status = Object.fromEntries((await c.conversations()).map((row) => [row.id, row.status]));
  expect(status).toEqual({ c1: "invited", c2: "open", c3: "invited" });
  expect(c.notifications()).toHaveLength(3);
  expect(c.notifications()).toEqual(expect.arrayContaining([
    { title: "Peter invites you to a conversation", body: "Topic" },
    { title: "Peter started a conversation", body: "Topic", threadId: "work" },
    { title: "Rustam invites you to a conversation", body: "Topic" },
  ]));
  expect(c.toasts().sort()).toEqual(["invited", "invited", "open"]);
});

it("leaves an invitation to the user when it cannot be accepted automatically", async () => {
  const c = await conversation();
  await c.setPerson({ projectId: "gone", rules: "r", autoAccept: true });
  c.spawn.mockRejectedValueOnce(new Error("Project not found"));
  relay.deliverTo("c2", [incoming("peter", "start", "Hello")]);
  await vi.waitFor(() => expect(c.spawn).toHaveBeenCalledTimes(1));
  await vi.waitFor(async () => expect((await c.conversations()).find((row) => row.id === "c2")).toMatchObject({ status: "invited", threadId: null }));
  expect(c.notifications().at(-1)?.body).toContain("Project not found");
  relay.deliverTo("c4", [incoming("peter", "start", "Taken back"), incoming("peter", "stop", "Never mind")]);
  await vi.waitFor(async () => expect((await c.conversations()).find((row) => row.id === "c4")?.status).toBe("closed"));
  expect(c.spawn).toHaveBeenCalledTimes(1);
});

it("saves each of a person's settings on its own and uses them in new conversations", async () => {
  const c = await conversation();
  expect(await c.person()).toMatchObject({ projectId: null, autoAccept: false, rules: DEFAULT_RULES, messageLimit: 10 });
  await c.setPerson({ projectId: "docs" });
  await c.setPerson({ autoAccept: true });
  await c.setPerson({ rules: "Own" });
  await c.setPerson({ messageLimit: 3 });
  expect(await c.person()).toMatchObject({ projectId: "docs", autoAccept: true, rules: "Own", messageLimit: 3 });
  await c.setPerson({ projectId: null });
  expect(await c.person()).toMatchObject({ projectId: null, autoAccept: false, rules: "Own", messageLimit: 3 });
  await c.start("Rustam");
  await c.start("Peter");
  expect((await c.conversations()).map((row) => [row.peer.name, row.direction, row.rules]).sort()).toEqual([
    ["Peter", "in", DEFAULT_RULES], ["Peter", "out", "Own"], ["Rustam", "out", DEFAULT_RULES],
  ]);
});

it("starts everyone with the plugin's settings until the user changes them for that person", async () => {
  const c = await conversation();
  await c.setSettings({ rules: "Ours", messageLimit: 1 });
  expect(await c.person()).toMatchObject({ rules: "Ours", messageLimit: 1 });
  await c.setPerson({ rules: "Own", projectId: "docs" });
  await c.setSettings({ rules: "Newer", messageLimit: 5 });
  expect(await c.person()).toMatchObject({ rules: "Own", messageLimit: 5, projectId: "docs" });
  await c.start("Rustam");
  expect((await c.conversations()).find((row) => row.peer.name === "Rustam")?.rules).toBe("Newer");
  await expect(c.setSettings({ messageLimit: -1 })).rejects.toThrow();
});

it("takes the user's name and picture from the relay and changes them there", async () => {
  const c = await conversation();
  expect((await c.app()).me.name).toBe("Me on the relay");
  const picture = "data:image/png;base64,iVBORw0KGgo=";
  await c.harness.behavior.callRpc("setProfile", { picture });
  await c.harness.behavior.callRpc("setProfile", { name: "New name" });
  expect(relay.profiles).toEqual({ "buzz.example.com": { name: "New name", picture } });
  expect(await c.app()).toMatchObject({ me: { name: "New name" }, pictures: { me: picture } });
  await expect(c.harness.behavior.callRpc("setProfile", { name: " " })).rejects.toThrow();
});

it("gives every server the same name and picture", async () => {
  const c = await conversation();
  const call = (method: string, input: unknown) => c.harness.behavior.callRpc(method, input);
  const [first, second] = ["buzz.example.com", "other.example.com"];
  const picture = "data:image/png;base64,iVBORw0KGgo=";
  await call("setProfile", { picture });
  relay.profiles[second] = { name: "Someone I was there", picture: null };
  await call("join", { invite: second });
  expect(relay.profiles[second]).toEqual({ name: "Me on the relay", picture });
  await call("setProfile", { name: "New name" });
  expect(relay.profiles[first]!.name).toBe("Me on the relay");
  await call("activate", { host: first });
  await vi.waitFor(() => expect(relay.profiles[first]).toEqual({ name: "New name", picture }));
  expect(await c.app()).toMatchObject({ me: { name: "New name" }, pictures: { me: picture } });
});

it("keeps several servers and talks only through the active one", async () => {
  const c = await conversation();
  const call = (method: string, input: unknown) => c.harness.behavior.callRpc(method, input);
  const [first, second] = ["buzz.example.com", "other.example.com"];
  await c.accept();
  await call("join", { invite: second });
  expect(await c.app()).toMatchObject({ host: second, connection: "online", servers: [first, second] });

  // The first server's conversation waits, keeps its names and never reaches the second one.
  expect(await c.state()).toMatchObject({ id: "c1", host: first, status: "open", peer: { name: "Peter" } });
  expect(await c.share("Wrong server", [file])).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(first) }] });
  await expect(c.stop()).rejects.toThrow(first);
  relay.deliver([incoming("peter", "say", "Sent through the second server")]);
  await c.start("Rustam");
  expect((await c.conversations()).map(({ host, messageCount }) => [host, messageCount]).sort()).toEqual([[first, 1], [second, 1]]);
  expect(relay.uploaded).toEqual([]);
  expect(relay.postedTo).toEqual([second]);

  await call("activate", { host: first });
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({ host: first, connection: "online" }));
  expect(await c.share("Right server")).not.toHaveProperty("isError", true);
  expect(relay.postedTo).toEqual([second, first]);
  await expect(call("activate", { host: "unknown.example.com" })).rejects.toThrow("Join this server first");
});

it("stays on its server when another one refuses", async () => {
  const c = await conversation();
  relay.refused = "other.example.com";
  await expect(c.harness.behavior.callRpc("join", { invite: "other.example.com" })).rejects.toThrow("not a member");
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({
    host: "buzz.example.com", connection: "online", error: null, servers: ["buzz.example.com"],
  }));
});

it("ends a server's conversations on leaving it and goes on with the next one", async () => {
  const c = await conversation();
  const leave = (host: string) => c.harness.behavior.callRpc("leave", { host });
  await c.accept();
  await c.harness.behavior.callRpc("join", { invite: "other.example.com" });
  await c.harness.behavior.callRpc("activate", { host: "buzz.example.com" });
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({ host: "buzz.example.com", connection: "online" }));
  await leave("buzz.example.com");
  expect(relay.posted).toMatchObject([{ type: "stop" }]);
  expect((await c.state()).status).toBe("closed");
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({
    host: "other.example.com", connection: "online", servers: ["other.example.com"],
  }));
  await leave("other.example.com");
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({ host: null, error: null, people: [], servers: [], connection: "offline" }));
});

it("knows whose agent is working on the next message", async () => {
  const c = await conversation({ messageLimit: 3 });
  const progress = async () => (await c.state()).progress;
  expect(await progress()).toBeNull();
  await c.accept();
  expect(await progress()).toBe("mine");
  await c.share("Question");
  expect(await progress()).toBe("mine"); // still in the turn that sent it
  await c.idle("Asked");
  expect(await progress()).toBe("sent");
  relay.deliver([incoming("peter", "say", "Answer")]);
  await vi.waitFor(async () => expect(await progress()).toBe("mine"));
  await c.idle("Nothing to add");
  expect(await progress()).toBeNull();
  await c.share("For you", [], "work", "user");
  await c.share("The last one before the pause");
  expect(await c.state()).toMatchObject({ status: "open", progress: "sent" });
  relay.deliver([incoming("peter", "say", "This has to wait")]);
  await vi.waitFor(async () => expect(await c.state()).toMatchObject({ status: "paused", progress: null }));
  await c.resume();
  expect(await c.state()).toMatchObject({ status: "open", progress: "mine" });
});

it("shows how far a message got on the other side", async () => {
  const c = await conversation();
  const progress = async () => (await c.state()).progress;
  await c.accept();
  await c.idle("Read it");
  await c.share("Question");
  const [id] = (await c.call("messages", { id: "c1" }) as { messages: Message[] }).messages.filter((m) => m.mine).map((m) => m.id);
  const hears = async (author: string, step: number, shown: string | null) => {
    relay.deliver([], [{ message: id, author, step }]);
    await vi.waitFor(async () => expect(await progress()).toBe(shown));
  };
  expect(await progress()).toBe("sent");
  await hears("rustam", 2, "sent"); // only the other person can say so
  await hears("peter", 1, "delivered");
  await hears("peter", 2, "theirs");
  await hears("peter", 1, "theirs"); // the relay repeats what was before
  // Their agent writes and goes on working.
  relay.deliver([incoming("peter", "say", "I started, more later")]);
  await vi.waitFor(async () => expect(await progress()).toBe("mine"));
  await c.idle("Nothing to add");
  expect(await progress()).toBe("theirs");
  await hears("peter", 3, null);
});

it("tells the sender how far their message got, also after a break", async () => {
  const c = await conversation();
  const heard = (...steps: [string, number][]) => vi.waitFor(() => expect(relay.reported).toEqual(steps));
  await heard(["opening", 1]);
  await c.accept();
  await heard(["opening", 1], ["opening", 2]);
  relay.deaf = true;
  await c.idle("Read it");
  relay.deaf = false;
  relay.reported = [];
  await c.reconnect();
  await heard(["opening", 3]);
  await c.reconnect();
  await vi.waitFor(async () => expect((await c.app()).connection).toBe("online"));
  await heard(["opening", 3]);
});

it("does not say that the agent works on a message that waits in the queue or for the user", async () => {
  const c = await conversation({ messageLimit: 1 });
  await c.accept();
  await c.idle("Read it");
  const steps = (id: string) => relay.reported.filter(([message]) => message === id).map(([, step]) => step);
  relay.deliver([{ ...incoming("peter", "say", "free"), id: "free" }]);
  await vi.waitFor(() => expect(steps("free")).toEqual([2]));
  await c.idle("Done");
  await vi.waitFor(() => expect(steps("free")).toEqual([2, 3]));
  c.send.mockClear();

  const arrives = async (id: string, delivery?: object) => {
    if (delivery) c.send.mockResolvedValueOnce(delivery as any);
    relay.deliver([{ ...incoming("peter", "say", id), id }]);
    await vi.waitFor(() => expect(steps(id)).toEqual([1]));
  };
  const queuedAs = (id: string) => ({ ok: true, delivery: "queued", queuedMessage: { id } });
  await arrives("busy", queuedAs("q1"));
  await vi.waitFor(() => expect(c.send).toHaveBeenCalledTimes(1));
  await c.idle("The turn before");
  expect(steps("busy")).toEqual([1]);
  await c.dispatched("q1");
  await vi.waitFor(() => expect(steps("busy")).toEqual([1, 2]));
  await c.idle("Done");
  await vi.waitFor(() => expect(steps("busy")).toEqual([1, 2, 3]));

  await arrives("removed", queuedAs("q2"));
  await vi.waitFor(() => expect(c.send).toHaveBeenCalledTimes(2));
  await c.cancelled("q2");
  await vi.waitFor(() => expect(steps("removed")).toEqual([1, 3]));
  expect((await c.state()).progress).toBeNull();

  await c.share("One in a row");
  await arrives("paused");
  await vi.waitFor(async () => expect((await c.state()).status).toBe("paused"));
  await c.idle("Another turn");
  expect(steps("paused")).toEqual([1]);
  await c.resume();
  await vi.waitFor(() => expect(steps("paused")).toEqual([1, 2]));
});

it("calls the user only when their agent waits for them", async () => {
  const c = await conversation({ messageLimit: 0 });
  await c.accept();
  c.asked("buzz");
  const turn = async (read: boolean, ...waiting: ("peer" | "user")[]) => {
    c.markRead.mockClear();
    await c.active(read);
    for (const next of waiting) await c.share("Update", [], "work", next);
    await c.idle("Done");
    return c.markRead.mock.calls.length > 0 ? "quiet" : "calls";
  };
  expect(await turn(true, "peer")).toBe("quiet");
  expect(await turn(true, "peer", "user")).toBe("calls");
  expect(await turn(true)).toBe("calls");
  expect(await turn(false, "peer")).toBe("calls"); // an earlier result is still unread
  c.asked("user");
  expect(await turn(true, "peer")).toBe("calls"); // the answer to the user's own message
  c.asked("user", "buzz");
  expect(await turn(true, "peer")).toBe("calls"); // the user wrote in the middle of the turn
  c.asked("subagent", "user");
  expect(await turn(true, "peer")).toBe("calls"); // the end of a subagent's turn is not where this one began
  c.asked("buzz", ...Array<"subagent">(60).fill("subagent"), "user");
  expect(await turn(true, "peer")).toBe("calls"); // too much happened in the turn to see who asked first
  c.asked("subagent", "buzz");
  expect(await turn(true, "peer")).toBe("quiet");
});

it("keeps a copy of every file, also of one that could not be downloaded at first", async () => {
  const c = await conversation();
  const files = async () => {
    const { messages } = (await c.harness.behavior.callRpc("messages", { id: "c1" })) as { messages: Message[] };
    return messages.flatMap((m) => m.files);
  };
  await c.accept();
  await c.share("Mine", [file]);
  expect(readFileSync((await files())[0]!.path!, "utf8")).toBe(readFileSync(file, "utf8"));
  relay.lost = true;
  const theirs = { name: "theirs.txt", size: 7, sha256: "1", url: "u", mime: "text/plain" };
  relay.deliver([{ ...incoming("peter", "say", "Look"), files: [theirs] }]);
  await vi.waitFor(async () => expect((await files())[1]).toEqual({ name: "theirs.txt", size: 7, path: null }));
  relay.lost = false;
  await c.reconnect();
  await vi.waitFor(async () => expect((await files())[1]!.path).not.toBeNull());
  expect(readFileSync((await files())[1]!.path!, "utf8")).toBe("content");
});

it("clears ended conversations from the list for good", async () => {
  const c = await conversation();
  const clear = () => c.harness.behavior.callRpc("clear", { ids: ["c1"] });
  await clear();
  expect(await c.state()).toMatchObject({ status: "invited", hidden: false });
  await c.accept();
  await c.stop();
  await clear();
  await c.reconnect();
  await vi.waitFor(async () => expect((await c.app()).connection).toBe("online"));
  expect(await c.conversations()).toMatchObject([
    { id: "c1", status: "closed", hidden: true, threadId: "work", peer: { pubkey: "peter" } },
  ]);
});

it("changes the rules of a running conversation from the next message on", async () => {
  const c = await conversation();
  await expect(c.setRules("Too early")).rejects.toThrow("not active");
  await c.accept();
  await c.setRules("Answer in French");
  expect((await c.state()).rules).toBe("Answer in French");
  expect(c.send).not.toHaveBeenCalled();
  relay.deliver([incoming("peter", "say", "Next")]);
  await vi.waitFor(() => expect(c.send).toHaveBeenCalledTimes(1));
  const input = JSON.stringify(c.send.mock.calls);
  expect(input).toContain("Answer in French");
  expect(input).not.toContain("Only review");
  await c.stop();
  await expect(c.setRules("Too late")).rejects.toThrow("not active");
});

it("rejects another thread and a pending decision before any upload, then sends a refusal alone", async () => {
  const c = await conversation();
  expect(await c.share("Early", [file])).toMatchObject({ isError: true });
  await c.accept();
  expect(await c.share("Unrelated", [file], "elsewhere")).toMatchObject({ isError: true });
  c.pending.push({ status: "pending" });
  expect(await c.share("Wait", [file])).toMatchObject({ isError: true });
  await c.idle("Approval pending");
  c.pending.pop();
  await c.share("Declined");
  expect(relay.uploaded).toEqual([]);
  expect(relay.posted).toEqual([{ type: "say", text: "Declined", files: [] }]);
});

it("sends files only on the specified update and never reuses them later", async () => {
  const c = await conversation();
  await c.accept();
  await c.share("Report", [file]);
  await c.share("Verified");
  expect(relay.uploaded).toEqual(["turns.test.ts"]);
  expect(relay.posted).toMatchObject([
    { type: "say", files: [{ name: "turns.test.ts" }] }, { type: "say", files: [] },
  ]);
  expect((await c.state()).status).toBe("open");
  await c.stop();
  expect(await c.share("Too late", [file])).toMatchObject({ isError: true });
  expect(relay.uploaded).toHaveLength(1);
  expect((await c.state()).status).toBe("closed");
});

it("holds incoming messages across local turns and reconnects, then sends one batch to the same thread", async () => {
  const c = await conversation({ messageLimit: 1 });
  await expect(c.setPaused(true)).rejects.toThrow("not active");
  await c.accept();
  await c.setPaused(true);
  await c.setPaused(true);
  const first = incoming("peter", "say", "First");
  relay.deliver([first]);
  await vi.waitFor(async () => expect(await c.state()).toMatchObject({ manualPause: true, waiting: 1 }));
  c.asked("user");
  await c.idle("Private work");
  await c.share("I can still send");
  relay.past = [first, incoming("peter", "say", "Second")];
  await c.reconnect();
  await vi.waitFor(async () => expect((await c.state()).waiting).toBe(2));
  expect(c.send).not.toHaveBeenCalled();
  await c.setPaused(false);
  await c.setPaused(false);
  expect(relay.posted.map((m) => m.type)).toEqual(["pause", "say", "resume"]);
  expect(c.spawn).toHaveBeenCalledTimes(1);
  expect(c.send).toHaveBeenCalledTimes(1);
  expect(c.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "work" }));
  expect(JSON.stringify(c.send.mock.calls)).toMatch(/First.*Second/);
  expect(await c.state()).toMatchObject({ manualPause: false, waiting: 0 });
});

it("shows peer pauses without turns or receipts, and a remote resume cannot lift our pause", async () => {
  const c = await conversation();
  const pause = incoming("peter", "pause", "not chat");
  relay.deliver([pause]);
  await vi.waitFor(async () => expect((await c.state()).peerPaused).toBe(true));
  await c.accept();
  expect(JSON.stringify(c.spawn.mock.calls)).not.toContain("not chat");
  expect(await c.threadMessages()).toMatchObject([{}, { type: "pause", afterMessageId: "opening" }]);
  expect(JSON.stringify(await c.share("Delivered later"))).toContain("paused");
  await c.setPaused(true);
  relay.deliver([incoming("peter", "resume", ""), pause, incoming("peter", "say", "Wait")]);
  await vi.waitFor(async () => expect(await c.state()).toMatchObject({ manualPause: true, peerPaused: false, waiting: 1 }));
  expect(relay.reported.map(([id]) => id)).not.toContain(pause.id);
  relay.deliver([incoming("peter", "stop", "Disconnected by the user.")]);
  await vi.waitFor(async () => expect((await c.state()).status).toBe("closed"));
  await expect(c.setPaused(false)).rejects.toThrow("not active");
  expect(c.send).not.toHaveBeenCalled();
});

it("does not claim a failed pause or wake an empty thread on resume", async () => {
  const c = await conversation();
  await c.accept();
  relay.online = false;
  await expect(c.setPaused(true)).rejects.toThrow("offline");
  expect((await c.state()).manualPause).toBe(false);
  relay.online = true;
  await c.setPaused(true);
  await c.setPaused(false);
  expect(c.send).not.toHaveBeenCalled();
});

it("does not wake the agent for an answer after the limit until the user continues", async () => {
  const c = await conversation({ messageLimit: 2 });
  await c.accept();
  const seen = c.notifications().length;
  const answer = async (text: string, count: number) => {
    relay.deliver([incoming("peter", "say", text)]);
    await vi.waitFor(async () => expect((await c.state()).messageCount).toBe(count));
  };
  await c.share("one");
  await answer("Below the limit", 3);
  expect(c.send).toHaveBeenCalledTimes(1);
  await c.share("two");
  await c.share("three"); // more in the same turn is fine
  expect(relay.posted).toHaveLength(3);
  expect((await c.state()).status).toBe("open"); // nothing waits yet, so there is nothing to continue with
  await expect(c.resume()).rejects.toThrow("not paused");

  await answer("First", 6);
  await answer("Second", 7);
  expect(c.send).toHaveBeenCalledTimes(1);
  expect((await c.state()).status).toBe("paused");
  expect(c.notifications().slice(seen)).toEqual([{ title: "Continue with Peter?", body: "Topic. Your agent has sent 2 messages in a row.", threadId: "work" }]);
  expect(c.toasts().at(-1)).toBe("paused");
  expect(c.markUnread).toHaveBeenCalledTimes(1);

  await c.share("The user asked for this one");
  expect(relay.posted).toHaveLength(4);
  expect((await c.state()).status).toBe("paused");

  await c.reconnect();
  await vi.waitFor(async () => expect((await c.app()).connection).toBe("online"));
  expect((await c.state()).status).toBe("paused");
  expect(c.send).toHaveBeenCalledTimes(1);

  await c.resume();
  expect(c.send).toHaveBeenCalledTimes(2);
  const passedOn = JSON.stringify(c.send.mock.lastCall);
  expect(passedOn).toContain("First");
  expect(passedOn).toContain("Second");
  expect(await c.state()).toMatchObject({ status: "open", progress: "mine" });
  await c.share("four");
  await answer("The count began again", 10);
  expect(c.send).toHaveBeenCalledTimes(3);
  expect(c.notifications().slice(seen)).toHaveLength(1);
});

it("counts only the messages since the user last wrote to the agent, and a pause ends when they do", async () => {
  const c = await conversation({ messageLimit: 2 });
  await c.accept();
  const write = async (who: "user" | "buzz" | "agent") => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    c.asked(who);
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  const answer = async (text: string) => {
    const { messageCount } = await c.state();
    relay.deliver([incoming("peter", "say", text)]);
    await vi.waitFor(async () => expect((await c.state()).messageCount).toBe(messageCount + 1));
    return (await c.state()).status;
  };
  await c.share("one");
  await c.share("two");
  await write("user");
  expect(await answer("The user wrote in between")).toBe("open");
  await c.share("three");
  expect(await answer("One since then")).toBe("open");
  await write("buzz");
  await c.share("four");
  await write("agent");
  expect(await answer("Waits")).toBe("paused"); // neither this plugin nor another agent is the user
  await c.idle("Sent");
  expect(c.send).toHaveBeenCalledTimes(2);

  await write("user");
  await c.share("The user asked for this one");
  expect((await c.state()).status).toBe("paused"); // one turn at a time
  await c.idle("Sent");
  await vi.waitFor(async () => expect((await c.state()).status).toBe("open"));
  expect(JSON.stringify(c.send.mock.lastCall)).toContain("Waits");
  expect(c.send).toHaveBeenCalledTimes(3);
  await c.share("five");
  expect(await answer("Two since then")).toBe("paused");
});

it("keeps a paused answer in history when the peer disconnects, even after a failed Continue", async () => {
  const c = await conversation({ messageLimit: 1 });
  await c.accept();
  await c.share("one");
  relay.deliver([incoming("peter", "say", "Answer")]);
  await vi.waitFor(async () => expect((await c.state()).status).toBe("paused"));
  c.send.mockRejectedValueOnce(new Error("bb is busy"));
  await expect(c.resume()).rejects.toThrow("bb is busy");
  expect((await c.state()).status).toBe("paused");
  c.send.mockClear();
  relay.deliver([incoming("peter", "stop", "Disconnected by the user.")]);
  await vi.waitFor(async () => expect((await c.state()).status).toBe("closed"));
  await c.idle("Working on something else");
  expect(c.send).not.toHaveBeenCalled();
  const transcript = await c.threadMessages() as Message[];
  expect(transcript).toMatchObject([{}, {}, { text: "Answer" }, { type: "stop", afterMessageId: transcript[1]!.id }]);
  expect(c.notifications().at(-1)).toEqual({ title: "Peter disconnected", body: "Topic", threadId: "work" });
});

it("calls the user for an answer that has to wait while the agent is still at work", async () => {
  const c = await conversation({ messageLimit: 1 });
  await c.accept();
  c.asked("buzz");
  await c.active(true);
  await c.share("one");
  relay.deliver([incoming("peter", "say", "Quick answer")]);
  await vi.waitFor(() => expect(c.markUnread).toHaveBeenCalled());
  await c.idle("Sent");
  expect(c.markRead).not.toHaveBeenCalled();
});

it("allows unlimited updates when the limit is zero", async () => {
  const c = await conversation({ messageLimit: 0 });
  await c.accept();
  for (let i = 0; i < 12; i++) await c.share(String(i));
  expect((await c.state()).status).toBe("open");
  expect(relay.posted).toHaveLength(12);
});

it("notifies once on disconnect without sending, stopping or archiving the working thread", async () => {
  const c = await conversation();
  await c.accept();
  await c.active(true);
  const stop = incoming("peter", "stop", "End");
  const seen = c.notifications().length;
  relay.deliver([
    stop,
    { ...incoming("peter", "say", "After disconnect"), plain: true, createdAt: Date.now() },
  ]);
  await vi.waitFor(async () => expect((await c.state()).status).toBe("closed"));
  relay.deliver([stop]);
  await c.stop();
  expect(c.notifications().slice(seen)).toEqual([{ title: "Peter disconnected", body: "Topic", threadId: "work" }]);
  expect(c.toasts().filter((status) => status === "closed")).toHaveLength(1);
  expect(await c.threadMessages()).toMatchObject([{ id: "opening" }, { type: "stop", afterMessageId: "opening" }]);
  expect(c.send).not.toHaveBeenCalled();
  expect((await c.state()).messageCount).toBe(2);
  expect(c.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
  expect(c.harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
});

it("closes an outgoing invitation on decline and tells its owner without waking the agent", async () => {
  const c = await conversation();
  await c.start("Peter");
  const id = relay.channel;
  relay.deliverTo(id, [incoming("peter", "stop", "Declined.")]);
  await vi.waitFor(() => expect(c.notifications().at(-1)).toEqual({
    title: "Peter declined the invitation", body: "New", threadId: "work",
  }));
  expect((await c.conversations()).find((row) => row.id === id)?.status).toBe("closed");
  const transcript = await c.threadMessages() as Message[];
  expect(transcript).toMatchObject([{ mine: true, type: "start" }, { type: "stop", afterMessageId: transcript[0]!.id }]);
  expect(c.send).not.toHaveBeenCalled();
  expect(c.spawn).not.toHaveBeenCalled();
});

it("distinguishes a disconnect from the same words sent as a message in every view", async () => {
  const c = await conversation();
  await c.accept();
  const text = "Disconnected by the user.";
  relay.deliver([incoming("peter", "say", text)]);
  await vi.waitFor(async () => expect((await c.state()).last).toEqual({ mine: false, type: "say", text }));
  relay.deliver([incoming("peter", "stop", text)]);
  await vi.waitFor(async () => expect((await c.state()).last).toEqual({ mine: false, type: "stop", text }));
  const pair = [{ type: "say", text }, { type: "stop", text }];
  expect(c.send).toHaveBeenCalledTimes(1);
  const transcript = await c.call("messages", { id: "c1" }) as { messages: Message[] };
  expect(transcript.messages.slice(-2)).toMatchObject(pair);
  expect((await c.threadMessages() as Message[]).slice(-2)).toMatchObject(pair);
});

it("preserves declines as a distinct kind of stop in the conversation preview", async () => {
  const c = await conversation();
  await c.stop();
  expect(c.toasts()).toEqual(["invited"]);
  expect((await c.state()).last).toEqual({ mine: true, type: "stop", text: "Declined." });
});

it("Stop closes only Buzz, even when the user continues working", async () => {
  const c = await conversation();
  await c.accept();
  await c.stop();
  await c.idle("Private work continues");
  expect(c.toasts()).toEqual(["invited"]);
  expect(relay.posted).toMatchObject([{ type: "stop" }]);
  expect((await c.state()).last).toEqual({ mine: true, type: "stop", text: "Disconnected by the user." });
  expect(c.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
  expect(c.harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
});

it("never recovers private thread output or silently retries an offline share", async () => {
  const c = await conversation();
  await c.accept();
  relay.online = false;
  expect(await c.share("Failed")).toMatchObject({ isError: true });
  await c.idle("Private text");
  relay.online = true;
  await c.reconnect();
  await vi.waitFor(async () => expect((await c.harness.behavior.callRpc("state", null))).toMatchObject({ connection: "online" }));
  await c.share("Resent explicitly");
  expect(relay.posted).toMatchObject([{ text: "Resent explicitly" }]);
  expect(c.harness.inspection.sdk.callsTo("threads.output")).toHaveLength(0);
  expect(c.send).not.toHaveBeenCalled();
});

it("disconnects the conversations of a thread that is archived or deleted", async () => {
  for (const event of ["thread.archived", "thread.deleted"] as const) {
    const c = await conversation();
    await c.accept();
    await c.harness.behavior.emitThreadEvent(event, { thread: makeThreadResponse({ id: "elsewhere" }) });
    expect((await c.state()).status).toBe("open");
    await c.harness.behavior.emitThreadEvent(event, { thread: makeThreadResponse({ id: "work" }) });
    expect((await c.state()).status).toBe("closed");
    expect(relay.posted.map((m) => m.type)).toEqual(["stop"]);
    await c.harness.behavior.emitThreadEvent(event, { thread: makeThreadResponse({ id: "work" }) });
    expect(relay.posted).toHaveLength(1);
  }
});

it("does not let a message to one person hide that another conversation needs the user", async () => {
  const c = await conversation();
  await c.accept();
  c.asked("buzz");
  await c.active(true);
  await c.share("Question", [], "work", "user");
  expect(await c.start("Rustam")).not.toMatchObject({ isError: true });
  const rustam = relay.channel;
  await c.idle("I need your decision");
  await c.active(true);
  await c.share("Another question", [], "work", "user");
  const more = { conversation: rustam, message: "One more thing", files: [], waiting_for: "peer" };
  expect(await c.harness.behavior.callAgentTool("buzz_send", more, { threadId: "work", projectId: "p" })).not.toMatchObject({ isError: true });
  await c.idle("Two questions for you");
  expect(c.markRead).not.toHaveBeenCalled();
});

it("keeps a thread that opened by itself unread until the user has seen it", async () => {
  const c = await conversation();
  await c.setPerson({ autoAccept: true, projectId: "p" });
  // bb reports the new thread as read, and does so before it takes the mark.
  c.markUnread.mockImplementationOnce(async () => (await c.active(true), { ok: true }));
  relay.deliverTo("c2", [{ ...incoming("peter", "start", "Look"), id: "second" }]);
  await vi.waitFor(() => expect(c.markUnread).toHaveBeenCalledWith({ threadId: "work" }));
  expect(c.notifications()).toMatchObject([{ title: expect.stringContaining("invites") }, { threadId: "work" }]);
  c.asked("buzz");
  await c.harness.behavior.callAgentTool("buzz_send", { conversation: "c2", message: "Found it", files: [], waiting_for: "peer" }, { threadId: "work", projectId: "p" });
  await c.idle("Answered");
  expect(c.markRead).not.toHaveBeenCalled();
  c.markUnread.mockImplementationOnce(async () => {
    await c.active(true);
    throw new Error("busy");
  });
  relay.deliverTo("c3", [{ ...incoming("peter", "start", "And this"), id: "third" }]);
  await vi.waitFor(() => expect(c.markUnread).toHaveBeenCalledTimes(2));
  expect(c.notifications()).toHaveLength(3); // the user hears of it all the same
  await c.harness.behavior.callAgentTool("buzz_send", { conversation: "c3", message: "Seen", files: [], waiting_for: "peer" }, { threadId: "work", projectId: "p" });
  await c.idle("Answered");
  expect(c.markRead).not.toHaveBeenCalled();
});

it("shows the agent at work on a queued message in its own turn, and not after a failed one", async () => {
  const c = await conversation();
  const progress = async () => (await c.state()).progress;
  await c.accept();
  await c.emit("thread.failed");
  expect(await progress()).toBeNull();
  c.send.mockResolvedValueOnce({ ok: true, delivery: "queued", queuedMessage: { id: "q1" } } as any);
  relay.deliver([incoming("peter", "say", "While you are busy")]);
  await vi.waitFor(async () => expect(await progress()).toBe("mine"));
  await c.idle("The turn before");
  expect(await progress()).toBe("mine");
  await c.dispatched("q1");
  expect(await progress()).toBe("mine");
  await c.idle("Done");
  expect(await progress()).toBeNull();
  c.send.mockResolvedValueOnce({ ok: true, delivery: "queued", queuedMessage: { id: "q2" } } as any);
  relay.deliver([incoming("peter", "say", "Still busy?")]);
  await vi.waitFor(() => expect(c.send).toHaveBeenCalledTimes(2));
  await c.stop();
  await c.dispatched("q2");
  expect(await progress()).toBeNull(); // the user disconnected meanwhile
});

it("finds its invitation again when the relay's answer to it got lost", async () => {
  const c = await conversation();
  relay.silent = true;
  expect(await c.start("Rustam")).toMatchObject({ isError: true });
  expect(await c.conversations()).toHaveLength(1);
  relay.silent = false;
  relay.deliverTo(relay.channel, [incoming("me", "start", "Invite"), incoming("rustam", "say", "Here is the answer")]);
  await vi.waitFor(() => expect(JSON.stringify(c.send.mock.calls)).toContain("Here is the answer"));
  expect((await c.conversations()).find((x) => x.peer.name === "Rustam")).toMatchObject({ direction: "out", status: "open", threadId: "work" });
  expect(await c.threadMessages()).toMatchObject([{ mine: true, type: "start", turnId: "t1", afterSeq: 7 }, { mine: false }]);
  expect(await c.start("Rustam")).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Already linked") }] });
  expect(relay.posted).toHaveLength(1);
});

it("treats its own message that only comes back later like one the relay confirmed", async () => {
  const c = await conversation({ messageLimit: 1 });
  await c.accept();
  relay.silent = true;
  expect(await c.share("The last one before the pause")).toMatchObject({ isError: true });
  relay.deliver([incoming("me", "say", "The last one before the pause"), incoming("peter", "say", "Answer")]);
  await vi.waitFor(async () => expect((await c.state()).status).toBe("paused")); // it counts
  expect(c.send).not.toHaveBeenCalled();
  await expect(c.stop()).rejects.toThrow("no answer");
  relay.deliver([incoming("me", "stop", "Disconnected by the user.")]);
  await vi.waitFor(async () => expect((await c.state()).status).toBe("closed"));
});

it("disconnects a thread that went away once its server is active again", async () => {
  const c = await conversation();
  const [first, second] = ["buzz.example.com", "other.example.com"];
  await c.accept();
  await c.call("join", { invite: second });
  await c.start("Peter"); // the same person on another server is another conversation
  c.gone.add("work");
  await c.emit("thread.archived");
  const statuses = async () => Object.fromEntries((await c.conversations()).map(({ host, status }) => [host, status]));
  expect(await statuses()).toEqual({ [first]: "open", [second]: "closed" });
  await c.call("activate", { host: first });
  await vi.waitFor(async () => expect(await statuses()).toEqual({ [first]: "closed", [second]: "closed" }));
  expect(relay.posted.map((m) => m.type)).toEqual(["start", "stop", "stop"]);
  expect(c.send).not.toHaveBeenCalled();
});

it("does not join a server that hangs up, and leaves a newer choice alone", async () => {
  const c = await conversation();
  const [first, second] = ["buzz.example.com", "other.example.com"];
  relay.hangsUp = second;
  await expect(c.call("join", { invite: second })).rejects.toThrow("restricted");
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({ host: first, connection: "online", servers: [first] }));
  relay.hangsUp = "";
  relay.stuck = second;
  const joining = expect(c.call("join", { invite: second })).rejects.toThrow("Another server was chosen");
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({ host: second, connection: "connecting" }));
  await c.call("activate", { host: first });
  await joining;
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({ host: first, connection: "online", error: null }));
});

it("answers each attempt to join with its own result", async () => {
  const c = await conversation();
  let published = () => {};
  relay.publishing = new Promise((resolve) => (published = resolve));
  relay.refused = "third.example.com";
  const second = expect(c.call("join", { invite: "second.example.com" })).rejects.toThrow("Another server was chosen");
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({ host: "second.example.com", connection: "connecting" }));
  const third = expect(c.call("join", { invite: "third.example.com" })).rejects.toThrow("not a member");
  await second;
  published();
  await third;
});

it("goes on receiving when bb does not say which threads are still there", async () => {
  const c = await conversation();
  await c.accept();
  c.list.mockRejectedValueOnce(new Error("busy"));
  await c.reconnect();
  await vi.waitFor(async () => expect(await c.app()).toMatchObject({ connection: "online", error: "busy" }));
  relay.deliver([incoming("peter", "say", "Are you there?")]);
  await vi.waitFor(() => expect(JSON.stringify(c.send.mock.calls)).toContain("Are you there?"));
});

it("sends nothing after a break until the past messages are in", async () => {
  const c = await conversation();
  await c.accept();
  let release = () => {};
  relay.history = new Promise((resolve) => (release = resolve));
  relay.past = [incoming("me", "stop", "Disconnected by the user.")];
  await c.reconnect();
  await vi.waitFor(async () => expect((await c.app()).connection).toBe("online"));
  const [update, invitation] = [c.share("One more thing"), c.start("Rustam")];
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(relay.posted).toEqual([]);
  release();
  expect(await update).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("closed") }] });
  expect(await invitation).not.toMatchObject({ isError: true });
});

it("sends nothing on another connection than the one it began with", async () => {
  const c = await conversation();
  c.beforeSend.run = async () => void (await c.call("join", { invite: "other.example.com" }));
  const refusal = { isError: true, content: [{ text: expect.stringContaining("new connection") }] };
  expect(await c.start("Rustam", [file])).toMatchObject(refusal);
  await c.call("activate", { host: "buzz.example.com" });
  await vi.waitFor(async () => expect((await c.app()).connection).toBe("online"));
  await c.accept();
  c.beforeSend.run = async () => {
    await c.reconnect();
    await vi.waitFor(async () => expect((await c.app()).connection).toBe("online"));
  };
  expect(await c.share("Update", [file])).toMatchObject(refusal);
  expect([relay.uploaded, relay.posted]).toEqual([[], []]);
});

it("changes only the setting the user touched, and takes any limit an older version allowed", async () => {
  const c = await conversation({ rules: "Mine", messageLimit: 5000 });
  await c.setSettings({ rules: "Mine" });
  await c.setPerson({ projectId: "p" });
  await c.setSettings({ rules: "For everyone else" });
  expect(await c.person()).toMatchObject({ projectId: "p", rules: "Mine", messageLimit: 5000 });
});

it("knows who the user is after a restart without a server", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "ideal-buzz", settings: { secretKey: "1".repeat(64) }, sdk: { system: { config: async () => ({ primaryHostId: "here" }) } } as any,
  });
  await bb.storage.kv.set("me", "me");
  await plugin(bb);
  expect(await harness.behavior.callRpc("state", null)).toMatchObject({ host: null, me: { pubkey: "me" } });
  await harness.lifecycle.dispose();
});
