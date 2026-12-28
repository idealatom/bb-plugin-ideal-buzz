// How a conversation moves between the relay and the agent's thread. The relay is a fake.
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import plugin from "./server.js";

const relay = vi.hoisted(() => ({
  count: 0,
  posted: [] as { type: string; text: string }[],
  deliver: (_messages: unknown[]) => {},
}));
const incoming = (author: string, type: string, text: string) =>
  ({ id: `m${++relay.count}`, author, type, text, topic: "Topic", files: [], createdAt: relay.count });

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
      relay.deliver = (messages) => on("c1", messages);
      relay.deliver([incoming("peter", "start", "Hi")]);
    }
    async publishProfile() {}
    async post(_: string, message: { type: string; text: string }) {
      relay.posted.push(message);
      return incoming("me", message.type, message.text);
    }
  },
}));

async function conversation(settings: Record<string, unknown> = {}) {
  relay.posted = [];
  const handed: string[] = [];
  const archived: string[] = [];
  const pending: { status: string }[] = [];
  const thread = { id: "agent", status: "active", hasPendingInteraction: false };
  const spawn = vi.fn(async (_args: any) => makeThreadResponse({ id: "agent" }));
  const { bb, harness } = createFakePluginHost({
    pluginId: "ideal-buzz",
    settings: { secretKey: "1".repeat(64), ...settings },
    sdk: {
      threads: {
        spawn,
        list: async () => [thread],
        send: async ({ input }: any) => {
          handed.push(input.map((part: any) => part.text).join("\n"));
          return { ok: true, delivery: "sent", messageSequence: null };
        },
        archive: async ({ threadId }: any) => void archived.push(threadId),
        stop: async () => ({ ok: true }),
        interactions: { list: async () => pending },
        getPluginMetadata: async () => ({ conversationId: "c1" }),
      },
    } as any,
  });
  await bb.storage.kv.set("host", "buzz.example.com");
  await plugin(bb);
  const service = harness.behavior.runService("buzz");
  const rpc = (method: string, input: unknown = null) => harness.behavior.callRpc(method, input) as Promise<any>;
  const status = async () => (await rpc("state")).conversations[0]?.status;
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
  await vi.waitFor(async () => expect(await status()).toBe("invited"));
  await rpc("accept", { id: "c1", projectId: "p", rules: "r" });
  return {
    rpc, status, handed, archived, pending, spawn, thread,
    /** The agent ends its turn. */
    answer: async (lastAssistantText: string | null) => {
      await harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "agent" }), lastAssistantText });
      await settled();
    },
    peter: async (type: string, text: string) => {
      relay.deliver([incoming("peter", type, text)]);
      await settled();
    },
    ask: (question: string, options: string[]) =>
      harness.behavior.callAgentTool("buzz_ask", { question, options }, { threadId: "agent", projectId: "p" } as any),
    finish: () =>
      harness.behavior.callAgentTool("buzz_finish", { outcome: "Agreed" }, { threadId: "agent", projectId: "p" } as any),
    close: async () => {
      service.controller.abort();
      await harness.lifecycle.dispose();
    },
  };
}
const said = () => relay.posted.map((message) => message.text);

it("sends what the agent ends its turn with, once, from a hidden thread", async () => {
  const c = await conversation();
  expect(c.spawn.mock.calls[0]![0]).toMatchObject({ visibility: "hidden" });
  await c.answer("Hello");
  await c.answer("The owner chats with the agent");
  expect(said()).toEqual(["Hello"]);
  await c.close();
});

it("does not send the text of a turn that waits for the owner", async () => {
  const c = await conversation();
  c.pending.push({ status: "pending" });
  await c.answer("I asked my owner");
  c.pending.pop();
  await c.answer("Tuesday");
  expect(said()).toEqual(["Tuesday"]);
  await c.close();
});

it("asks the owner between two turns and tells the other side only the reply", async () => {
  const c = await conversation();
  const shown = async () => (await c.rpc("state")).conversations[0].question;
  await c.ask("Tuesday?", ["Yes", "No"]);
  expect(await shown()).toBeNull();
  await expect(c.rpc("answer", { id: "c1", text: "Yes" })).rejects.toThrow();
  await c.answer("I asked my owner");
  expect(await shown()).toEqual({ text: "Tuesday?", options: ["Yes", "No"] });
  await c.peter("say", "Are you there?");
  expect(c.handed).toHaveLength(0);
  await c.rpc("answer", { id: "c1", text: "Yes" });
  expect(await shown()).toBeNull();
  expect(c.handed[0]).toContain("Yes");
  await c.answer("Tuesday it is");
  expect(said()).toEqual(["Tuesday it is"]);
  expect(c.handed[1]).toContain("Are you there?");
  await c.close();
});

it("shows an agent that cannot go on by itself", async () => {
  const c = await conversation();
  const trouble = async () => (await c.rpc("state")).conversations[0].trouble;
  expect(await trouble()).toBeNull();
  c.thread.hasPendingInteraction = true;
  expect(await trouble()).toBe("approval");
  c.thread.status = "error";
  expect(await trouble()).toBe("failure");
  await c.close();
});

it("holds new messages back until the agent has answered", async () => {
  const c = await conversation();
  await c.peter("say", "And another thing");
  expect(c.handed).toHaveLength(0);
  await c.answer("First");
  expect(c.handed).toHaveLength(1);
  expect(c.handed[0]).toContain("And another thing");
  await c.answer("Second");
  expect(said()).toEqual(["First", "Second"]);
  await c.close();
});

it.each([[{}, 10], [{ messageLimit: 3 }, 3]])("pauses after the set number of messages: %j", async (settings, limit) => {
  const c = await conversation(settings);
  for (let i = 1; i <= limit; i++) {
    expect(await c.status()).toBe("open");
    await c.answer(`a${i}`);
    await c.peter("say", `p${i}`);
  }
  expect(await c.status()).toBe("paused");
  expect(c.handed).toHaveLength(limit - 1);
  await c.rpc("resume", { id: "c1" });
  expect(await c.status()).toBe("open");
  expect(c.handed).toHaveLength(limit);
  await c.close();
});

it("never pauses when the limit is 0", async () => {
  const c = await conversation({ messageLimit: 0 });
  for (let i = 0; i < 15; i++) {
    await c.answer(`a${i}`);
    await c.peter("say", `p${i}`);
  }
  expect(await c.status()).toBe("open");
  expect(said()).toHaveLength(15);
  await c.close();
});

it.each(["me", "peter"])("puts the agent away when %s ends the conversation", async (who) => {
  const c = await conversation();
  if (who === "me") await c.finish();
  else await c.peter("done", "Agreed");
  expect(await c.status()).toBe("closed");
  expect(c.archived).toEqual(["agent"]);
  await c.answer("Bye");
  expect(said()).toEqual(who === "me" ? ["Agreed"] : []);
  await c.close();
});
