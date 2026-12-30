// How a conversation moves between the relay and the agent's thread. The relay is a fake.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, onTestFinished, vi } from "vitest";
import type { BuzzState, Message, Terms } from "./contract.js";
import { DEFAULT_RULES } from "./prompts.js";
import plugin from "./server.js";

const relay = vi.hoisted(() => ({
  count: 0,
  posted: [] as { type: string; text: string; files?: unknown[] }[],
  postedTo: [] as string[],
  watched: [] as string[],
  /** Comes in while the invitation is still being sent, if its channel is watched by then. */
  quickReply: null as unknown,
  /** Downloads fail. */
  lost: false,
  uploaded: [] as string[],
  online: true,
  refused: "",
  /** What each server keeps about this user. */
  profiles: {} as Record<string, { name: string; picture: string | null }>,
  deliver: (_messages: unknown[]) => {},
  deliverTo: (_channel: string, _messages: unknown[]) => {},
}));
const incoming = (author: string, type: string, text: string) =>
  ({ id: `m${++relay.count}`, author, type, text, topic: "Topic", files: [], createdAt: relay.count });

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
      if (relay.profiles[this.host]) on("me", relay.profiles[this.host]!);
      on("peter", { name: "Peter" });
      on("rustam", { name: "Rustam" });
    }
    watchMembers(on: (members: { pubkey: string }[]) => void) { on([{ pubkey: "peter" }, { pubkey: "rustam" }]); }
    async createChannel() { return `out${++relay.count}`; }
    watchInvitations(on: (channels: string[]) => void) { on(["c1"]); }
    watchMessages(channels: string[], on: (channel: string, messages: unknown[]) => void) {
      relay.watched = channels;
      relay.deliver = (messages) => on("c1", messages);
      relay.deliverTo = on;
      relay.deliver([{ ...incoming("peter", "start", "Hi"), id: "opening" }]);
    }
    async publishProfile(profile: { name: string; picture: string | null }) { relay.profiles[this.host] = profile; }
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
  relay.refused = "";
  relay.lost = false;
  relay.profiles = { "buzz.example.com": { name: "Me on the relay", picture: null } };
  const pending: { status: string }[] = [];
  const spawn = vi.fn(async () => makeThreadResponse({ id: "work" }));
  const send = vi.fn(async () => ({ ok: true, delivery: "sent", messageSequence: null }));
  const markRead = vi.fn(async () => ({ ok: true }));
  /** The thread's latest turns, newest first, as bb records them. */
  let turns: unknown[] = [];
  const notified = vi.fn(async (_call: { input: { title: string; body: string; threadId?: string } }) => ({ ok: true }));
  const { bb, harness } = createFakePluginHost({
    pluginId: "ideal-buzz",
    settings: { secretKey: "1".repeat(64) },
    sdk: { system: { config: async () => ({ primaryHostId: "here" }) }, threads: {
      spawn, send, markRead, interactions: { list: async () => pending },
      events: {
        list: async ({ types }: { types: string[] }) =>
          types.includes("turn/completed") ? turns : [{ seq: 7, scope: { kind: "turn", turnId: "t1" } }],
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
  const state = async () => (await app()).conversations[0]!;
  await vi.waitFor(async () => expect((await state())?.status).toBe("invited"));
  return {
    harness, app, state, pending, spawn, send, markRead, setPerson,
    notifications: () => notified.mock.calls.map(([{ input }]) => input),
    accept: () => behavior.callRpc("accept", { id, projectId: "p", rules: "Only review" }),
    stop: () => behavior.callRpc("stop", { id }),
    resume: () => behavior.callRpc("resume", { id }),
    setSettings: (values: Partial<Terms>) => behavior.setSettings(values),
    person: async () => (await app()).people.find((p) => p.pubkey === "peter")!,
    conversations: async () => (await app()).conversations,
    setRules: (rules: string) => behavior.callRpc("setRules", { id, rules }),
    threadMessages: (threadId = "work") => behavior.callRpc("threadMessages", { threadId }),
    start: (to: string, files: string[] = [], threadId = "work") =>
      behavior.callAgentTool("buzz_start", { to, topic: "New", message: "Invite", files, waiting_for: "peer" }, { threadId, projectId: "p" }),
    /** Who wrote the messages of the turn that ends next: this plugin or the user. */
    asked: (...by: ("buzz" | "user")[]) => {
      const end = { type: "turn/completed", data: {} };
      const requests = by.map((who) => ({
        type: "client/turn/requested", data: who === "buzz" ? { originPluginId: "ideal-buzz" } : {},
      }));
      turns = [end, ...requests, end, { type: "client/turn/requested", data: {} }];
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
  expect(messages).toMatchObject([
    { id: "opening", conversationId: "c1", mine: false, type: "start", text: "Hi", turnId: null },
    { conversationId: "c1", mine: true, type: "say", files: [{ name: "turns.test.ts" }], turnId: "t1", afterSeq: 7 },
    { mine: true, type: "start", text: "Invite", turnId: "t1", afterSeq: 7 },
  ]);
  expect((messages as { text: string }[])[1]!.text).toHaveLength(600);
  for (const hidden of [file, "Failed to post"]) expect(JSON.stringify(messages)).not.toContain(hidden);
  expect(await c.threadMessages("elsewhere")).toEqual([]);
  expect(c.send).not.toHaveBeenCalled();
});

it("allows other peers and other threads but never duplicates a live link or bypasses a pause", async () => {
  const c = await conversation({ messageLimit: 1 });
  await c.accept();
  expect(await c.start("Peter", [file])).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("c1") }] });
  await c.share("one");
  expect(await c.start("peter", [file])).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("resume") }] });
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
  const working = async () => (await c.state()).working;
  expect(await working()).toBeNull();
  await c.accept();
  expect(await working()).toBe("mine");
  await c.share("Question");
  await c.idle("Asked");
  expect(await working()).toBe("theirs");
  relay.deliver([incoming("peter", "say", "Answer")]);
  await vi.waitFor(async () => expect(await working()).toBe("mine"));
  await c.idle("Nothing to add");
  expect(await working()).toBeNull();
  await c.share("For you", [], "work", "user");
  expect(await working()).toBeNull();
  await c.share("The last one before the pause");
  expect(await c.state()).toMatchObject({ status: "paused", working: null });
});

it("calls the user only when their agent waits for them", async () => {
  const c = await conversation({ messageLimit: 4 });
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
  expect(await turn(true, "peer")).toBe("calls"); // the limit paused the conversation
  await c.resume();
  expect(await turn(false, "peer")).toBe("calls"); // an earlier result is still unread
  c.asked("user");
  expect(await turn(true, "peer")).toBe("calls"); // the answer to the user's own message
  c.asked("user", "buzz");
  expect(await turn(true, "peer")).toBe("calls"); // the user wrote in the middle of the turn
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
  expect(await c.conversations()).toMatchObject([{ id: "c1", status: "closed", hidden: true }]);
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

it("pauses on the limit, holds updates and resumes in the same thread", async () => {
  const c = await conversation({ messageLimit: 1 });
  await c.accept();
  await Promise.all([c.share("one"), c.share("two", [file])]);
  expect(relay.posted).toHaveLength(1);
  expect(relay.uploaded).toEqual([]);
  expect((await c.state()).status).toBe("paused");
  relay.deliver([incoming("peter", "say", "follow-up")]);
  await vi.waitFor(async () => expect((await c.state()).messageCount).toBe(3));
  expect(c.send).not.toHaveBeenCalled();
  await c.resume();
  expect(c.send).toHaveBeenCalledTimes(1);
  expect((await c.state()).status).toBe("open");
  expect(c.spawn).toHaveBeenCalledTimes(1);
});

it("allows unlimited updates when the limit is zero", async () => {
  const c = await conversation({ messageLimit: 0 });
  await c.accept();
  for (let i = 0; i < 12; i++) await c.share(String(i));
  expect((await c.state()).status).toBe("open");
  expect(relay.posted).toHaveLength(12);
});

it("receives a disconnect without stopping or archiving the working thread", async () => {
  const c = await conversation();
  await c.accept();
  relay.deliver([
    incoming("peter", "stop", "End"),
    { ...incoming("peter", "say", "After disconnect"), plain: true, createdAt: Date.now() },
  ]);
  await vi.waitFor(async () => expect((await c.state()).status).toBe("closed"));
  expect(c.send).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(c.send.mock.calls)).not.toContain("After disconnect");
  expect((await c.state()).messageCount).toBe(2);
  expect(c.harness.inspection.sdk.callsTo("threads.stop")).toHaveLength(0);
  expect(c.harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(0);
});

it("Stop closes only Buzz, even when the user continues working", async () => {
  const c = await conversation();
  await c.accept();
  await c.stop();
  await c.idle("Private work continues");
  expect(relay.posted).toMatchObject([{ type: "stop" }]);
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
