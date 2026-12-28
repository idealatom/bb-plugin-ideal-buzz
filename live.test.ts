// Two copies of the plugin talk through a real relay. Needs the key of a relay admin:
//   BUZZ_LIVE_HOST=buzz.example.com BUZZ_LIVE_ADMIN_KEY=<hex> npx vitest run live.test.ts
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import plugin from "./server.js";

const host = process.env.BUZZ_LIVE_HOST;
const adminKey = process.env.BUZZ_LIVE_ADMIN_KEY;

const textOf = (input: { text: string }[]) => input.map((part) => part.text).join("\n");

async function person(name: string, secretKey: string, messageLimit = 10) {
  const spawned: any[] = [];
  const sent: { threadId: string; text: string }[] = [];
  const stopped: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "ideal-buzz",
    settings: { secretKey, displayName: name, messageLimit },
    sdk: {
      threads: {
        get: async ({ threadId }: any) => makeThreadResponse({ id: threadId, projectId: "proj", environmentId: "env" }),
        spawn: async (args: any) => {
          spawned.push(args);
          return makeThreadResponse({ id: `${name}-negotiator-${spawned.length}` });
        },
        send: async ({ threadId, input }: any) => {
          sent.push({ threadId, text: textOf(input) });
          return { ok: true, delivery: "sent", messageSequence: null };
        },
        stop: async ({ threadId }: any) => void stopped.push(threadId),
        getPluginMetadata: async ({ threadId }: any) =>
          spawned[Number(threadId.split("-").at(-1)) - 1]?.pluginMetadata ?? {},
      },
    } as any,
  });
  await plugin(bb);
  const service = harness.behavior.runService("buzz");
  const rpc = (method: string, input: unknown = null) => harness.behavior.callRpc(method, input) as Promise<any>;
  const tool = async (threadId: string, toolName: string, input: unknown) => {
    const result: any = await harness.behavior.callAgentTool(toolName, input, { threadId, projectId: "proj" } as any);
    return { text: result.content[0].text as string, isError: result.isError === true };
  };
  const online = () => vi.waitFor(async () => expect((await rpc("state")).connection).toBe("online"), { timeout: 15_000 });
  const close = async () => {
    service.controller.abort();
    await service.done;
    await harness.lifecycle.dispose();
  };
  return { rpc, tool, spawned, sent, stopped, online, close };
}
const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 50 });

describe.skipIf(!host || !adminKey)("two people over a real relay", () => {
  let alice: Awaited<ReturnType<typeof person>>;
  let peter: Awaited<ReturnType<typeof person>>;
  const peterName = `Peter-${randomBytes(3).toString("hex")}`;

  beforeAll(async () => {
    alice = await person("Alice", adminKey!);
    peter = await person(peterName, randomBytes(32).toString("hex"), 3);
    await alice.rpc("join", { invite: host, name: "Alice" });
    await alice.online();
    const [{ url }] = await Promise.all([alice.rpc("invite"), alice.rpc("invite")]);
    await peter.rpc("join", { invite: url, name: peterName });
    await peter.online();
    await eventually(async () => {
      expect((await alice.rpc("state")).people.map((p: any) => p.name)).toContain(peterName);
      expect((await peter.rpc("state")).people.map((p: any) => p.name)).toContain("Alice");
    });
  });
  afterAll(async () => {
    await alice?.close();
    await peter?.close();
  });

  const invited = async (topic: string) => {
    let found: any;
    await eventually(async () => {
      found = (await peter.rpc("state")).conversations.find((c: any) => c.topic === topic);
      expect(found?.status).toBe("invited");
    });
    return found;
  };

  it("settles a topic, with a file, and reports to both sides", async () => {
    const path = join(tmpdir(), "spec.md");
    writeFileSync(path, "# API");
    const started = await alice.tool("main", "buzz_start", {
      to: peterName.toLowerCase(), topic: "API format", message: "JSON or XML?", notes: "secret budget", files: [path],
    });
    expect(started).toMatchObject({ isError: false });
    const conversation = await invited("API format");
    expect(peter.spawned).toHaveLength(0);

    const { threadId } = await peter.rpc("accept", { id: conversation.id, projectId: "p2", rules: "Be brief" });
    expect(threadId).toBe(`${peterName}-negotiator-1`);
    const prompt = textOf(peter.spawned[0].input);
    expect(prompt).toContain("JSON or XML?");
    expect(prompt).toContain("Be brief");
    expect(prompt).not.toContain("secret budget");
    expect(readFileSync(/^\/.*spec\.md$/m.exec(prompt)![0], "utf8")).toBe("# API");

    expect((await peter.tool(threadId, "buzz_say", { message: "JSON" })).isError).toBe(false);
    await eventually(() => expect(alice.spawned).toHaveLength(1));
    expect(alice.spawned[0]).toMatchObject({ parentThreadId: "main", parentNotifications: "off", environment: { type: "reuse" } });
    expect(textOf(alice.spawned[0].input)).toContain("secret budget");

    await alice.tool("Alice-negotiator-1", "buzz_say", { message: "Agreed, v1 only" });
    await eventually(() => expect(peter.sent.at(-1)?.text).toContain("Agreed, v1 only"));
    expect(peter.sent.at(-1)?.threadId).toBe(threadId);

    await peter.tool(threadId, "buzz_finish", { outcome: "JSON, v1" });
    await eventually(() => expect(alice.sent.at(-1)).toMatchObject({ threadId: "main", text: expect.stringContaining("JSON, v1") }));
    await eventually(async () => {
      for (const side of [alice, peter])
        expect((await side.rpc("state")).conversations.find((c: any) => c.id === conversation.id).status).toBe("closed");
    });
    expect((await peter.tool(threadId, "buzz_say", { message: "more" })).isError).toBe(true);
  });

  it("pauses at the limit, goes on when allowed, and stops for both", async () => {
    await alice.tool("main2", "buzz_start", { to: peterName, topic: "Endless", message: "0" });
    const { id } = await invited("Endless");
    const { threadId } = await peter.rpc("accept", { id, projectId: "p2", rules: "r" });
    for (let i = 0; i < 3; i++)
      expect((await peter.tool(threadId, "buzz_say", { message: `m${i}` })).isError).toBe(false);
    expect((await peter.tool(threadId, "buzz_say", { message: "over" })).text).toContain("limit");
    const status = async () => (await peter.rpc("state")).conversations.find((c: any) => c.id === id).status;
    expect(await status()).toBe("paused");
    await peter.rpc("resume", { id });
    expect(await status()).toBe("open");
    expect((await peter.tool(threadId, "buzz_say", { message: "again" })).isError).toBe(false);

    await alice.rpc("stop", { id });
    await eventually(async () => expect(await status()).toBe("closed"));
    expect(peter.sent.at(-1)?.text).toContain("stopped");
    expect(alice.stopped).toHaveLength(1);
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
    await eventually(() => expect(peter.sent.at(-1)).toMatchObject({ threadId: "p-main", text: expect.stringContaining("stopped") }));
  });

  it("delivers after a reconnect what was sent meanwhile", async () => {
    await alice.tool("main4", "buzz_start", { to: peterName, topic: "Offline", message: "Hi" });
    const { id } = await invited("Offline");
    const { threadId } = await peter.rpc("accept", { id, projectId: "p2", rules: "r" });
    await peter.tool(threadId, "buzz_say", { message: "one" });
    await eventually(() => expect(textOf(alice.spawned.at(-1).input)).toContain("one"));
    const negotiator = `Alice-negotiator-${alice.spawned.length}`;
    const rejoined = peter.rpc("join", { invite: host, name: peterName });
    expect((await alice.tool(negotiator, "buzz_say", { message: "sent while away" })).isError).toBe(false);
    await rejoined;
    await eventually(() => expect(peter.sent.at(-1)).toMatchObject({ threadId, text: expect.stringContaining("sent while away") }));
    expect(peter.sent.filter((m) => m.text.includes("sent while away"))).toHaveLength(1);
    await peter.rpc("stop", { id });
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

  it("names the people it knows when the name is wrong", async () => {
    const result = await alice.tool("main", "buzz_start", { to: "Nobody", topic: "t", message: "m" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(peterName);
  });
});
