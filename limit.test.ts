import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import plugin from "./server.js";

let messages = 0;
const incoming = (author: string, type: string, text: string) =>
  ({ id: `m${++messages}`, author, type, text, topic: "Topic", files: [], createdAt: messages });

vi.mock("./buzz.js", async (original) => ({
  ...(await original<typeof import("./buzz.js")>()),
  BuzzClient: class {
    pubkey = "me";
    #close = (_reason: string) => {};
    connect = async () => ({ closed: new Promise<string>((resolve) => (this.#close = resolve)) });
    close = () => this.#close("closed");
    watchProfiles() {}
    watchMembers() {}
    watchInvitations(on: (channels: string[]) => void) { on(["c1"]); }
    watchMessages(_: string[], on: (channel: string, messages: unknown[]) => void) {
      on("c1", [incoming("peter", "start", "Hi")]);
    }
    async publishProfile() {}
    post = async (_: string, message: { type: string; text: string }) => incoming("me", message.type, message.text);
  },
}));

async function conversation(settings: Record<string, unknown>) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "ideal-buzz",
    settings: { secretKey: "1".repeat(64), ...settings },
    sdk: {
      threads: {
        spawn: async () => makeThreadResponse({ id: "negotiator" }),
        send: async () => ({ ok: true, delivery: "sent", messageSequence: null }),
        getPluginMetadata: async () => ({ conversationId: "c1" }),
      },
    } as any,
  });
  await bb.storage.kv.set("host", "buzz.example.com");
  await plugin(bb);
  const service = harness.behavior.runService("buzz");
  const rpc = (method: string, input: unknown = null) => harness.behavior.callRpc(method, input) as Promise<any>;
  const status = async () => (await rpc("state")).conversations[0]?.status;
  await vi.waitFor(async () => expect(await status()).toBe("invited"));
  await rpc("accept", { id: "c1", projectId: "p", rules: "r" });
  /** How many of `count` messages went out. */
  const say = async (count: number) => {
    let sent = 0;
    for (let i = 0; i < count; i++) {
      const result: any = await harness.behavior.callAgentTool("buzz_say", { message: "x" }, { threadId: "negotiator", projectId: "p" } as any);
      if (!result.isError) sent++;
    }
    return sent;
  };
  const close = async () => {
    service.controller.abort();
    await harness.lifecycle.dispose();
  };
  return { rpc, status, say, close };
}

it.each([[{}, 10], [{ messageLimit: 3 }, 3]])("pauses after the set number of messages: %j", async (settings, limit) => {
  const { rpc, status, say, close } = await conversation(settings);
  expect(await say(limit + 2)).toBe(limit);
  expect(await status()).toBe("paused");
  await rpc("resume", { id: "c1" });
  expect(await say(limit + 2)).toBe(limit);
  await close();
});

it("never pauses when the limit is 0", async () => {
  const { status, say, close } = await conversation({ messageLimit: 0 });
  expect(await say(50)).toBe(50);
  expect(await status()).toBe("open");
  await close();
});
