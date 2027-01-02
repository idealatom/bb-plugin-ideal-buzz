// Local copies of the plugin talk through a real relay. Needs the key of a relay admin:
//   BUZZ_LIVE_HOST=buzz.example.com BUZZ_LIVE_ADMIN_KEY=<hex> npx vitest run live.test.ts
// Everything happens faster here than a relay allows by default. Start it with BUZZ_RATE_LIMIT_HUMAN_MESSAGES_PER_MIN,
// BUZZ_RATE_LIMIT_HUMAN_API_CALLS_PER_MIN and BUZZ_RATE_LIMIT_HUMAN_WS_EVENTS_PER_SEC set to 1000.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Bridge } from "./codex/bridge.js";
import { chunk, header, pixels } from "./png.fixture.js";
import plugin from "./server.js";

const host = process.env.BUZZ_LIVE_HOST;
const adminKey = process.env.BUZZ_LIVE_ADMIN_KEY;

const textOf = (input: { text: string }[]) => input.map((part) => part.text).join("\n");

async function person(name: string, secretKey: string) {
  const spawned: any[] = [];
  const sent: { threadId: string; text: string }[] = [];
  const stopped: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "ideal-buzz",
    settings: { secretKey },
    sdk: {
      system: { config: async () => ({ primaryHostId: "here" }) },
      threads: {
        events: { list: async () => [{ seq: 7, scope: { kind: "turn", turnId: "t1" } }] },
        list: async ({ threadIds }: any) => threadIds.map((id: string) => makeThreadResponse({ id })),
        get: async ({ threadId }: any) => makeThreadResponse({ id: threadId, projectId: "proj", environmentId: "env" }),
        spawn: async (args: any) => {
          spawned.push(args);
          return makeThreadResponse({ id: `${name}-work-${spawned.length}` });
        },
        send: async ({ threadId, input }: any) => {
          sent.push({ threadId, text: textOf(input) });
          return { ok: true, delivery: "sent", messageSequence: null };
        },
        archive: async () => ({ ok: true }),
        stop: async ({ threadId }: any) => void stopped.push(threadId),
        interactions: { list: async () => [] },
        output: async () => ({ output: null }),
      },
    } as any,
  });
  await plugin(bb);
  let service = harness.behavior.runService("buzz");
  const rpc = (method: string, input: unknown = null) => harness.behavior.callRpc(method, input) as Promise<any>;
  const tool = async (threadId: string, toolName: string, input: unknown) => {
    const result: any = await harness.behavior.callAgentTool(toolName, { waiting_for: "peer", ...(input as object) }, { threadId, projectId: "proj" } as any);
    return { text: result.content[0].text as string, isError: result.isError === true };
  };
  /** The agent of a thread ends its turn with this text. */
  const answer = (threadId: string, lastAssistantText: string) =>
    harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: threadId }), lastAssistantText });
  const online = () => vi.waitFor(async () => expect((await rpc("state")).connection).toBe("online"), { timeout: 15_000 });
  const leave = async () => {
    service.controller.abort();
    await service.done;
  };
  const comeBack = async () => {
    service = harness.behavior.runService("buzz");
    await online();
  };
  const close = async () => {
    await leave();
    await harness.lifecycle.dispose();
  };
  return { rpc, tool, answer, spawned, sent, stopped, online, leave, comeBack, close };
}
const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 50 });

describe.skipIf(!host || !adminKey)("people over a real relay", () => {
  let alice: Awaited<ReturnType<typeof person>>;
  let peter: Awaited<ReturnType<typeof person>>;
  let rustam: Awaited<ReturnType<typeof person>>;
  const peterName = `Peter-${randomBytes(3).toString("hex")}`;
  const rustamName = `Rustam-${randomBytes(3).toString("hex")}`;

  beforeAll(async () => {
    alice = await person("Alice", adminKey!);
    peter = await person(peterName, randomBytes(32).toString("hex"));
    rustam = await person(rustamName, randomBytes(32).toString("hex"));
    await alice.rpc("join", { invite: host, name: "Alice" });
    await alice.online();
    const [first, second] = await Promise.all([alice.rpc("invite"), alice.rpc("invite")]);
    await peter.rpc("join", { invite: first.url, name: peterName });
    await rustam.rpc("join", { invite: second.url, name: rustamName });
    await Promise.all([peter.online(), rustam.online()]);
    await eventually(async () => {
      expect((await alice.rpc("state")).people.map((p: any) => p.name)).toEqual(expect.arrayContaining([peterName, rustamName]));
      expect((await peter.rpc("state")).people.map((p: any) => p.name)).toContain("Alice");
    });
  });
  afterAll(async () => {
    await alice?.close();
    await peter?.close();
    await rustam?.close();
  });

  const invited = async (topic: string, recipient = peter) => {
    let found: any;
    await eventually(async () => {
      found = (await recipient.rpc("state")).conversations.find((c: any) => c.topic === topic);
      expect(found?.status).toBe("invited");
    });
    return found;
  };

  it("keeps a conversation in the original thread and one visible project thread through review, release and feedback", async () => {
    const path = join(tmpdir(), "spec.md");
    writeFileSync(path, "# Check canonical tags");
    const started = await alice.tool("audit", "buzz_start", {
      to: peterName.toLowerCase(), topic: "SEO audit", message: "Verify these findings", files: [path],
    });
    expect(started.isError, started.text).toBe(false);
    const { id } = await invited("SEO audit");
    expect(started.text).toContain(id);
    expect(await alice.rpc("threadMessages", { threadId: "audit" })).toMatchObject([
      { conversationId: id, mine: true, type: "start", files: [{ name: "spec.md" }], turnId: "t1", afterSeq: 7 },
    ]);
    expect(peter.spawned).toHaveLength(0);
    const { threadId } = await peter.rpc("accept", { id, projectId: "p2", rules: "Ask before editing" });
    expect(peter.spawned[0]).toMatchObject({ projectId: "p2", visibility: "visible", environment: { type: "project-default" } });
    expect(peter.spawned[0].parentThreadId).toBeUndefined();
    const prompt = textOf(peter.spawned[0].input);
    expect(prompt).toContain("Verify these findings");
    expect(prompt).toContain("Ask before editing");
    expect(prompt).toContain(id);
    expect(readFileSync(/^\/.*spec\.md$/m.exec(prompt)![0], "utf8")).toBe("# Check canonical tags");

    await peter.answer(threadId, "Private discussion with Peter");
    await peter.tool(threadId, "buzz_send", { conversation: id, message: "Two issues confirmed" });
    await eventually(() => expect(alice.sent.at(-1)).toMatchObject({ threadId: "audit", text: expect.stringContaining("Two issues confirmed") }));
    await alice.answer("audit", "Private decision from Alice");
    await alice.tool("audit", "buzz_send", { conversation: id, message: "Please fix the second one" });
    await eventually(() => expect(peter.sent.at(-1)).toMatchObject({ threadId, text: expect.stringContaining("Please fix the second one") }));
    await peter.tool(threadId, "buzz_send", { conversation: id, message: "Deployed, please retest" });
    await eventually(() => expect(alice.sent.at(-1)?.text).toContain("Deployed, please retest"));
    await alice.tool("audit", "buzz_send", { conversation: id, message: "Verified" });
    await eventually(() => expect(peter.sent.at(-1)?.text).toContain("Verified"));
    for (const side of [alice, peter]) {
      const state = await side.rpc("state");
      expect(state.conversations.find((c: { id: string }) => c.id === id)).toMatchObject({
        status: "open", threadId: side === alice ? "audit" : threadId,
      });
      const { messages } = await side.rpc("messages", { id });
      expect(messages.map((m: { text: string }) => m.text)).toEqual([
        "Verify these findings", "Two issues confirmed", "Please fix the second one", "Deployed, please retest", "Verified",
      ]);
      expect(side.stopped).toHaveLength(0);
    }
    expect(alice.spawned).toHaveLength(0);
    expect(peter.spawned).toHaveLength(1);
    await peter.tool(threadId, "buzz_send", { conversation: id, message: "One more question" });
    await eventually(() => expect(alice.sent.at(-1)?.text).toContain("One more question"));
    await alice.rpc("stop", { id });
  });

  it("returns a file to the original thread without putting file contents in either prompt", async () => {
    const topic = "Look up an order";
    const orders = join(tmpdir(), "orders.tsv");
    const code = randomBytes(12).toString("hex");
    const data = "unused\t00000000\n".repeat(131072) + `order-90001\t${code}\n`;
    writeFileSync(orders, data);
    const before = alice.spawned.length;
    const started = await alice.tool("lookup", "buzz_start", {
      to: peterName, topic, message: "Return order-90001 as a file", files: [orders],
    });
    expect(started.isError, started.text).toBe(false);
    const { id } = await invited(topic);
    const { threadId } = await peter.rpc("accept", { id, projectId: "p2", rules: "Share the requested row only" });
    const prompt = textOf(peter.spawned.at(-1).input);
    expect(prompt.length).toBeLessThan(3000);
    expect(prompt).not.toContain(code);
    const received = readFileSync(/^\/.*orders\.tsv$/m.exec(prompt)![0], "utf8");
    expect(received === data).toBe(true);

    const report = join(tmpdir(), "отчёт.txt");
    const row = /^order-90001\t.*$/m.exec(received)![0];
    writeFileSync(report, row);
    expect(await peter.tool(threadId, "buzz_send", {
      conversation: id, message: "Found", files: [report],
    })).toMatchObject({ isError: false });
    expect(await peter.rpc("threadMessages", { threadId })).toMatchObject([
      { conversationId: id, mine: false, type: "start", files: [{ name: "orders.tsv" }] },
      { conversationId: id, mine: true, type: "say", files: [{ name: "отчёт.txt" }] },
    ]);
    await eventually(() => expect(alice.sent.at(-1)?.threadId).toBe("lookup"));
    expect(alice.spawned).toHaveLength(before);
    const outcome = alice.sent.at(-1)!.text;
    expect(outcome).not.toContain(code);
    expect(readFileSync(/^\/.*отчёт\.txt$/m.exec(outcome)![0], "utf8")).toBe(row);
    const { messages } = await alice.rpc("messages", { id });
    expect(messages).toMatchObject([
      { type: "start" },
      { type: "say", files: [{ name: "отчёт.txt" }] },
    ]);
    expect(readFileSync(messages[1].files[0].path, "utf8")).toBe(row);
    // The sender keeps what was sent, whatever happens to the original.
    writeFileSync(report, "changed since");
    const sent = await peter.rpc("messages", { id });
    expect(readFileSync(sent.messages[1].files[0].path, "utf8")).toBe(row);
    await peter.rpc("stop", { id });
  });

  it("allows two threads with the same person and rejects a duplicate before acceptance", async () => {
    const links = [];
    for (const topic of ["Products", "Filters"]) {
      const invite = { to: peterName, topic, message: "Check " + topic };
      const [started, duplicate] = await Promise.all([
        alice.tool(topic, "buzz_start", invite), alice.tool(topic, "buzz_start", { ...invite, topic: "Duplicate" }),
      ]);
      const { id } = await invited(topic);
      expect(started.isError).toBe(false);
      expect(duplicate).toMatchObject({ isError: true, text: expect.stringContaining(id) });
      const { threadId } = await peter.rpc("accept", { id, projectId: "p2", rules: "Review only" });
      links.push({ id, threadId });
    }
    const [first, second] = links;
    await alice.tool("Filters", "buzz_send", { conversation: second.id, message: "Filter details" });
    await eventually(() => expect(peter.sent.at(-1)).toMatchObject({
      threadId: second.threadId, text: expect.stringContaining("Filter details"),
    }));
    expect((await peter.rpc("messages", { id: first.id })).messages).toHaveLength(1);
    await alice.rpc("stop", { id: second.id });
    await alice.tool("Products", "buzz_send", { conversation: first.id, message: "Product details" });
    await eventually(() => expect(peter.sent.some((m) =>
      m.threadId === first.threadId && m.text.includes("Product details"))).toBe(true));
    await alice.rpc("stop", { id: first.id });
  });

  it("routes two peers independently in one thread even with the same topic", async () => {
    const topic = "Catalog";
    const contacts = [[peter, peterName], [rustam, rustamName]] as const;
    const channels = await Promise.all(contacts.map(async ([peer, to]) => {
      const start = await alice.tool("catalog", "buzz_start", { to, topic, message: `For ${to}` });
      expect(start.isError, start.text).toBe(false);
      const { id } = await invited(topic, peer);
      const { threadId } = await peer.rpc("accept", { id, projectId: "p2", rules: "Review only" });
      await peer.tool(threadId, "buzz_send", { conversation: id, message: `From ${to}` });
      await eventually(() => expect(alice.sent).toContainEqual({
        threadId: "catalog", text: expect.stringContaining(`From ${to}`),
      }));
      await alice.tool("catalog", "buzz_send", { conversation: id, message: `Reply to ${to}` });
      await eventually(() => expect(peer.sent).toContainEqual({
        threadId, text: expect.stringContaining(`Reply to ${to}`),
      }));
      return id;
    }));
    expect(channels[0]).not.toBe(channels[1]);
    for (const [peer, name] of contacts) {
      const links = (await peer.rpc("state")).conversations.filter((c: any) => c.topic === topic);
      expect(links).toHaveLength(1);
      const { messages } = await peer.rpc("messages", { id: links[0].id });
      expect(messages.map((m: any) => m.text)).toEqual([`For ${name}`, `From ${name}`, `Reply to ${name}`]);
      await alice.rpc("stop", { id: links[0].id });
    }
  });

  it("stops for both", async () => {
    await alice.tool("main2", "buzz_start", { to: peterName, topic: "Endless", message: "0" });
    const { id } = await invited("Endless");
    const { threadId } = await peter.rpc("accept", { id, projectId: "p2", rules: "r" });
    await alice.rpc("stop", { id });
    await eventually(async () =>
      expect((await peter.rpc("state")).conversations.find((c: any) => c.id === id).status).toBe("closed"));
    expect(peter.sent.filter((m) => m.threadId === threadId)).toHaveLength(0);
    expect((await peter.rpc("messages", { id })).messages.at(-1)).toMatchObject({ type: "stop", mine: false });
    expect(peter.stopped).toHaveLength(0);
  });

  it("lets an ordinary member start, and the other side decline", async () => {
    const started = await peter.tool("p-main", "buzz_start", { to: "Alice", topic: "From Peter", message: "Hi" });
    expect(started).toMatchObject({ isError: false });
    let id = "";
    await eventually(async () => {
      const found = (await alice.rpc("state")).conversations.find((c: any) => c.topic === "From Peter");
      expect(found?.status).toBe("invited");
      id = found.id;
    });
    await alice.rpc("stop", { id });
    await eventually(async () =>
      expect((await peter.rpc("state")).conversations.find((c: any) => c.id === id).status).toBe("closed"));
    expect(peter.sent.filter((m) => m.threadId === "p-main")).toHaveLength(0);
  });

  it("delivers after a reconnect what was sent meanwhile", async () => {
    await alice.tool("main4", "buzz_start", { to: peterName, topic: "Offline", message: "Hi" });
    const { id } = await invited("Offline");
    const { threadId } = await peter.rpc("accept", { id, projectId: "p2", rules: "r" });
    await peter.tool(threadId, "buzz_send", { conversation: id, message: "Update before disconnect" });
    await eventually(() => expect(alice.sent.at(-1)?.text).toContain("Update before disconnect"));
    const rejoined = peter.rpc("join", { invite: host, name: peterName });
    await alice.tool("main4", "buzz_send", { conversation: id, message: "sent while away" });
    await rejoined;
    await eventually(() => expect(peter.sent.at(-1)).toMatchObject({ threadId, text: expect.stringContaining("sent while away") }));
    expect(peter.sent.filter((m) => m.text.includes("sent while away"))).toHaveLength(1);
    await peter.rpc("stop", { id });
  });

  it("shows the sender how far a message got, whoever was away meanwhile", async () => {
    await alice.tool("steps", "buzz_start", { to: peterName, topic: "Steps", message: "Hi" });
    const { id } = await invited("Steps");
    const shows = (progress: string | null) => eventually(async () =>
      expect((await alice.rpc("state")).conversations.find((c: any) => c.id === id).progress).toBe(progress));
    await shows("delivered");
    const { threadId } = await peter.rpc("accept", { id, projectId: "p2", rules: "r" });
    await shows("theirs");
    await peter.answer(threadId, "Nothing to say");
    await shows(null);

    await peter.leave();
    await alice.tool("steps", "buzz_send", { conversation: id, message: "Are you there?" });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await shows("sent");
    await peter.comeBack();
    await shows("theirs");

    await alice.leave();
    await peter.answer(threadId, "Nothing to say");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await alice.comeBack();
    await shows(null);
    await alice.rpc("stop", { id });
  });

  it("ignores what the same identity starts in another bb", async () => {
    const twin = await person("Alice", adminKey!);
    try {
      await twin.rpc("join", { invite: host, name: "Alice" });
      await twin.online();
      const started = await alice.tool("main3", "buzz_start", { to: peterName, topic: "Elsewhere", message: "Hi" });
      expect(started.isError, started.text).toBe(false);
      const { id } = await invited("Elsewhere");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const state = await twin.rpc("state");
      expect(state.error).toBeNull();
      expect(state.conversations.map((c: any) => c.topic)).not.toContain("Elsewhere");
      await peter.rpc("stop", { id });
    } finally {
      await twin.close();
    }
  });

  it("talks to a person who uses Codex, whoever starts", async () => {
    const codexName = `Codex-${randomBytes(3).toString("hex")}`;
    const queued: { threadId: string; text: string }[] = [];
    const home = mkdtempSync(join(tmpdir(), "buzz-codex-"));
    const project = mkdtempSync(join(tmpdir(), "buzz-project-"));
    const codex = {
      queue: (threadId: string, text: string) => void queued.push({ threadId, text }),
      create: async (folder: string, name: string) => `${name} in ${folder}`,
      lastActive: async () => Date.now(),
      lastAsked: async () => 0,
      open: () => {},
      showPage: () => {},
      notify: () => {},
      projects: async () => [],
    };
    // Codex runs one copy per thread. The first listens for both.
    const [listening, sending] = [0, 1].map(() => new Bridge(home, codex));
    try {
      void listening.listen();
      await listening.change({ server: (await alice.rpc("invite")).url, name: codexName });
      await eventually(async () => expect((await alice.rpc("state")).people.map((p: any) => p.name)).toContain(codexName));

      const path = join(tmpdir(), "brief.md");
      writeFileSync(path, "# Brief");
      const image = join(project, "example.png");
      const original = Buffer.concat([...header, chunk("tEXt", Buffer.from("Author\0Private")), ...pixels]);
      const clean = Buffer.concat([...header, ...pixels]);
      writeFileSync(image, original);
      const started = await alice.tool("to-codex", "buzz_start", { to: codexName, topic: "Brief", message: "Read it", files: [path, image] });
      expect(started.isError, started.text).toBe(false);
      let id = "";
      await eventually(async () => {
        const found = (await sending.page()).conversations.find((c) => c.topic === "Brief");
        expect(found).toMatchObject({ status: "invited", with: { name: "Alice" } });
        id = found!.id;
      });
      const shows = (progress: string) => eventually(async () =>
        expect((await alice.rpc("state")).conversations.find((c: any) => c.id === id).progress).toBe(progress));
      await shows("delivered");
      await sending.accept(id, project);
      const brief = `Buzz · Alice · Brief in ${project}`;
      await eventually(() => expect(queued).toEqual([{ threadId: brief, text: expect.stringContaining("Read it") }]));
      expect(readFileSync(/^\/.*brief\.md$/m.exec(queued[0]!.text)![0], "utf8")).toBe("# Brief");
      expect(readFileSync(/^\/.*example\.png$/m.exec(queued[0]!.text)![0])).toEqual(clean);
      const answer = join(tmpdir(), "answer.txt");
      writeFileSync(answer, "42");
      await sending.send(brief, id, "Read, answer attached", [answer, image]);
      await eventually(() => expect(alice.sent.at(-1)).toMatchObject({ threadId: "to-codex", text: expect.stringContaining("Read, answer attached") }));
      expect(readFileSync(/^\/.*answer\.txt$/m.exec(alice.sent.at(-1)!.text)![0], "utf8")).toBe("42");
      expect(readFileSync(/^\/.*example\.png$/m.exec(alice.sent.at(-1)!.text)![0])).toEqual(clean);
      expect(readFileSync(image)).toEqual(original);
      expect(await alice.tool("to-codex", "buzz_send", { conversation: id, message: "Thanks, next one" })).toMatchObject({ isError: false });
      await eventually(() => expect(queued.slice(1)).toEqual([{ threadId: brief, text: expect.stringContaining("Thanks, next one") }]));
      await alice.answer("to-codex", "Waiting for the answer");
      await shows("delivered");
      await alice.rpc("stop", { id });
      await eventually(async () => expect((await sending.status(brief)).conversations).toHaveLength(0));
      expect(queued).toHaveLength(2);

      // The copy that starts it is not the one that hears the answer.
      const own = await sending.start("c2", { to: "Alice", topic: "From Codex", message: "Hi from Codex", files: [] });
      await invited("From Codex", alice);
      const { threadId } = await alice.rpc("accept", { id: own, projectId: "p1", rules: "r" });
      expect(await alice.tool(threadId, "buzz_send", { conversation: own, message: "Hi from bb" })).toMatchObject({ isError: false });
      await eventually(() => expect(queued.at(-1)).toMatchObject({ threadId: "c2", text: expect.stringContaining("Hi from bb") }));
      await sending.disconnect(own);
      await eventually(async () =>
        expect((await alice.rpc("state")).conversations.find((c: any) => c.id === own).status).toBe("closed"));
      expect(queued).toHaveLength(3);
      expect(alice.sent.filter((m) => m.threadId === threadId)).toHaveLength(0);

      await sending.autoAccept("Alice", project);
      await alice.tool("to-codex", "buzz_start", { to: codexName, topic: "By itself", message: "No one has to accept" });
      const opened = `Buzz · Alice · By itself in ${project}`;
      await eventually(() => expect(queued.at(-1)).toMatchObject({ threadId: opened, text: expect.stringContaining("No one has to accept") }));
      await sending.send(opened, (await sending.status(opened)).conversations[0]!.conversation, "Here I am", []);
      await eventually(() => expect(alice.sent.at(-1)).toMatchObject({ threadId: "to-codex", text: expect.stringContaining("Here I am") }));
    } finally {
      listening.close();
      sending.close();
    }
  });

  it("names the people it knows when the name is wrong", async () => {
    const result = await alice.tool("main", "buzz_start", { to: "Nobody", topic: "t", message: "m" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(peterName);
  });
});
