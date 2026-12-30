// How a conversation moves between the relay and the agent's thread. The relay is a fake.
import { fileURLToPath } from "node:url";
import { createFakePluginHost, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, onTestFinished, vi } from "vitest";
import plugin from "./server.js";

const relay = vi.hoisted(() => ({
  count: 0,
  posted: [] as { type: string; text: string; files?: unknown[] }[],
  uploaded: [] as string[],
  online: true,
  deliver: (_messages: unknown[]) => {},
  deliverTo: (_channel: string, _messages: unknown[]) => {},
}));
const incoming = (author: string, type: string, text: string) =>
  ({ id: `m${++relay.count}`, author, type, text, topic: "Topic", files: [], createdAt: relay.count });

vi.mock("./buzz.js", async (original) => ({
  ...(await original<typeof import("./buzz.js")>()),
  BuzzClient: class {
    pubkey = "me";
    #close = (_reason: string) => {};
    async connect(signal: AbortSignal) {
      signal.addEventListener("abort", () => this.close(), { once: true });
      return { closed: new Promise<string>((resolve) => (this.#close = resolve)) };
    }
    close = () => this.#close("closed");
    watchProfiles(on: (key: string, profile: { name: string }) => void) {
      on("peter", { name: "Peter" });
      on("rustam", { name: "Rustam" });
    }
    watchMembers(on: (members: { pubkey: string }[]) => void) { on([{ pubkey: "peter" }, { pubkey: "rustam" }]); }
    async createChannel() { return `out${++relay.count}`; }
    watchInvitations(on: (channels: string[]) => void) { on(["c1"]); }
    watchMessages(_: string[], on: (channel: string, messages: unknown[]) => void) {
      relay.deliver = (messages) => on("c1", messages);
      relay.deliverTo = on;
      relay.deliver([{ ...incoming("peter", "start", "Hi"), id: "opening" }]);
    }
    async publishProfile() {}
    async upload(name: string) {
      relay.uploaded.push(name);
      return { name, size: 1, sha256: "0", url: "u" };
    }
    async post(_: string, message: { type: string; text: string; files?: unknown[] }) {
      if (!relay.online) throw new Error("offline");
      relay.posted.push(message);
      return { ...incoming("me", message.type, message.text), files: message.files ?? [] };
    }
  },
}));

async function conversation(settings: Record<string, unknown> = {}) {
  relay.posted = [];
  relay.uploaded = [];
  relay.online = true;
  const pending: { status: string }[] = [];
  const spawn = vi.fn(async () => makeThreadResponse({ id: "work" }));
  const send = vi.fn(async () => ({ ok: true, delivery: "sent", messageSequence: null }));
  const { bb, harness } = createFakePluginHost({
    pluginId: "ideal-buzz",
    settings: { secretKey: "1".repeat(64), ...settings },
    sdk: { threads: {
      spawn, send, interactions: { list: async () => pending },
      events: { list: async () => [{ seq: 7, scope: { kind: "turn", turnId: "t1" } }] },
    } } as any,
  });
  await bb.storage.kv.set("host", "buzz.example.com");
  await plugin(bb);
  const { behavior } = harness;
  let service = behavior.runService("buzz");
  onTestFinished(async () => {
    service.controller.abort();
    await service.done;
    await harness.lifecycle.dispose();
  });
  const id = "c1";
  const state = async () => (await behavior.callRpc("state", null) as import("./contract.js").BuzzState).conversations[0]!;
  await vi.waitFor(async () => expect((await state())?.status).toBe("invited"));
  return {
    harness, state, pending, spawn, send,
    accept: () => behavior.callRpc("accept", { id, projectId: "p", rules: "Only review" }),
    stop: () => behavior.callRpc("stop", { id }),
    resume: () => behavior.callRpc("resume", { id }),
    setPerson: (settings: { projectId: string | null; rules: string; autoAccept: boolean }) =>
      behavior.callRpc("setPerson", { pubkey: "peter", ...settings }),
    person: async () => (await behavior.callRpc("state", null) as import("./contract.js").BuzzState).people.find((p) => p.pubkey === "peter")!,
    conversations: async () => (await behavior.callRpc("state", null) as import("./contract.js").BuzzState).conversations,
    setRules: (rules: string) => behavior.callRpc("setRules", { id, rules }),
    threadMessages: (threadId = "work") => behavior.callRpc("threadMessages", { threadId }),
    start: (to: string, files: string[] = [], threadId = "work") =>
      behavior.callAgentTool("buzz_start", { to, topic: "New", message: "Invite", files }, { threadId, projectId: "p" }),
    idle: (lastAssistantText: string) => behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "work" }), lastAssistantText,
    }),
    share: (message: string, files: string[] = [], threadId = "work") =>
      behavior.callAgentTool("buzz_send", { conversation: id, message, files }, { threadId, projectId: "p" }),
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

it("lists a thread's messages both ways, with filenames but no text, local paths or failed sends", async () => {
  const c = await conversation();
  await c.accept();
  await c.share("Sent to Peter", [file]);
  await c.start("Rustam");
  relay.online = false;
  await c.share("Failed to post");
  const messages = await c.threadMessages();
  expect(messages).toMatchObject([
    { id: "opening", conversationId: "c1", mine: false, type: "start", turnId: null },
    { conversationId: "c1", mine: true, type: "say", files: ["turns.test.ts"], turnId: "t1", afterSeq: 7 },
    { mine: true, type: "start", turnId: "t1", afterSeq: 7 },
  ]);
  for (const hidden of [file, "Sent to Peter", "Invite", "Failed to post"]) expect(JSON.stringify(messages)).not.toContain(hidden);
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

it("offers the same two tools in ordinary working threads", async () => {
  const c = await conversation();
  const config = await c.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
  expect(config.tools.map((t) => t.name).sort()).toEqual(["buzz_send", "buzz_start"]);
  const send = config.tools.find((t) => t.name === "buzz_send")!;
  const schema = send.inputSchema as { properties: Record<string, unknown> };
  expect(Object.keys(schema.properties).sort()).toEqual(["conversation", "files", "message"]);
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
  await expect(c.setPerson({ projectId: null, rules: "r", autoAccept: true })).rejects.toThrow("Choose a project");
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
});

it("leaves an invitation to the user when it cannot be accepted automatically", async () => {
  const c = await conversation();
  await c.setPerson({ projectId: "gone", rules: "r", autoAccept: true });
  c.spawn.mockRejectedValueOnce(new Error("Project not found"));
  relay.deliverTo("c2", [incoming("peter", "start", "Hello")]);
  await vi.waitFor(() => expect(c.spawn).toHaveBeenCalledTimes(1));
  await vi.waitFor(async () => expect((await c.conversations()).find((row) => row.id === "c2")).toMatchObject({ status: "invited", threadId: null }));
  relay.deliverTo("c4", [incoming("peter", "start", "Taken back"), incoming("peter", "stop", "Never mind")]);
  await vi.waitFor(async () => expect((await c.conversations()).find((row) => row.id === "c4")?.status).toBe("closed"));
  expect(c.spawn).toHaveBeenCalledTimes(1);
});

it("follows the common rules until a person gets their own", async () => {
  const c = await conversation({ rules: "Common" });
  expect((await c.person()).rules).toBe("Common");
  await c.setPerson({ projectId: "docs", rules: "Common", autoAccept: false });
  await c.harness.behavior.setSettings({ rules: "Common v2" });
  expect((await c.person()).rules).toBe("Common v2");
  await c.setPerson({ projectId: "docs", rules: "Own", autoAccept: false });
  expect((await c.person()).rules).toBe("Own");
  await c.start("Rustam");
  await c.start("Peter");
  expect((await c.conversations()).map((row) => [row.peer.name, row.direction, row.rules]).sort()).toEqual([
    ["Peter", "in", "Common"], ["Peter", "out", "Own"], ["Rustam", "out", "Common v2"],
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
