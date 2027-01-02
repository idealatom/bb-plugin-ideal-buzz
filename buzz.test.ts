// What the client makes of a relay that confirms, refuses or stays silent. The socket is a fake.
import { EventEmitter } from "node:events";
import { finalizeEvent } from "nostr-tools/pure";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BuzzClient, pauseMessage } from "./buzz.js";

const relay = vi.hoisted(() => ({
  events: [] as any[],
  out: (_data: unknown) => {},
  /** Requests that the relay leaves unanswered for now. */
  slow: [] as string[],
  answer: (_event: any): { ok?: [boolean, string]; copy?: boolean } => ({ ok: [true, ""], copy: true }),
}));

vi.mock("ws", () => ({
  default: class extends EventEmitter {
    #subs: string[] = [];
    constructor() {
      super();
      relay.out = (data) => this.#out(data);
      queueMicrotask(() => this.#out(["AUTH", "challenge"]));
    }
    #out(data: unknown) { this.emit("message", JSON.stringify(data)); }
    terminate() { this.emit("close"); }
    send(json: string) {
      const [verb, a] = JSON.parse(json);
      if (verb === "AUTH") this.#out(["OK", a.id, true, ""]);
      if (verb === "REQ") {
        this.#subs.push(a);
        if (!relay.slow.includes(a)) this.#out(["EOSE", a]);
      }
      if (verb !== "EVENT") return;
      relay.events.push(a);
      const { ok, copy } = relay.answer(a);
      if (copy) for (const sub of this.#subs) this.#out(["EVENT", sub, a]);
      if (ok) this.#out(["OK", a.id, ...ok]);
    }
  },
}));

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  relay.events = [];
  relay.slow = [];
  relay.answer = () => ({ ok: [true, ""], copy: true });
});
afterEach(() => vi.useRealTimers());

async function connected() {
  const client = new BuzzClient("buzz.example.com", "1".repeat(64));
  const { closed } = await client.connect(new AbortController().signal);
  client.watchMessages(["c1"], () => {});
  return { client, closed };
}
const say = (client: BuzzClient) => client.post("c1", { type: "say", text: "Same" });

it("sends the same text twice in one second as two messages", async () => {
  const { client } = await connected();
  const [first, second] = [await say(client), await say(client)];
  expect(first.createdAt).toBe(second.createdAt);
  expect(first.id).not.toBe(second.id);
});

it("distinguishes a pause and resume within one relay second", async () => {
  const { client } = await connected();
  const pause = await client.post("c1", pauseMessage(true));
  vi.advanceTimersByTime(42);
  const resume = await client.post("c1", pauseMessage(false));
  expect(pause).toMatchObject({ type: "pause", text: "", files: [] });
  expect(resume).toMatchObject({ type: "resume", createdAt: pause.createdAt + 42 });
});

it("takes its own message coming back for the relay's confirmation", async () => {
  const { client } = await connected();
  relay.answer = () => ({ copy: true });
  await expect(say(client)).resolves.toMatchObject({ text: "Same" });
});

it("passes on why the relay refused a message", async () => {
  const { client } = await connected();
  relay.answer = () => ({ ok: [false, "restricted"] });
  await expect(say(client)).rejects.toThrow(/^restricted$/);
});

it("reports a step as a reaction, and takes a repeated one for done", async () => {
  const { client } = await connected();
  await client.report("c1", "m1", 1);
  expect(relay.events).toMatchObject([{ kind: 7, content: "👀", tags: [["h", "c1"], ["e", "m1"]] }]);
  relay.answer = () => ({ ok: [false, "duplicate: reaction already exists"] });
  await expect(client.report("c1", "m1", 1)).resolves.toBeUndefined();
});

it("hears how far a message got, and ignores other reactions", async () => {
  const { client } = await connected();
  const heard = vi.fn();
  client.watchMessages(["c1"], heard);
  const reaction = (content: string) =>
    relay.out(["EVENT", "messages:2", finalizeEvent({ kind: 7, tags: [["h", "c1"], ["e", "m1"]], content, created_at: 1 }, new Uint8Array(32).fill(2))]);
  reaction("💬");
  expect(heard).toHaveBeenLastCalledWith("c1", [], [{ message: "m1", author: expect.any(String), step: 2 }]);
  reaction("👍");
  reaction("");
  expect(heard).toHaveBeenLastCalledWith("c1", [], []);
});

it("does not say so of a channel, which nobody could find in the panel", async () => {
  const { client } = await connected();
  relay.answer = () => ({});
  const result = expect(client.createChannel("Topic", "peter")).rejects.toThrow(/^Buzz did not answer in time$/);
  await vi.advanceTimersByTimeAsync(15_000);
  await result;
});

it("says that an unconfirmed message may have arrived, and reconnects to find out", async () => {
  const { client, closed } = await connected();
  relay.answer = () => ({});
  const result = expect(say(client)).rejects.toThrow("may have arrived");
  await vi.advanceTimersByTimeAsync(15_000);
  await result;
  await closed;
  expect(relay.events).toHaveLength(1);
});

it("has the past messages only once the relay sent those of every conversation", async () => {
  const { client } = await connected();
  const invited = (channel: string) =>
    ["EVENT", "invitations", finalizeEvent({ kind: 44100, tags: [["h", channel]], content: "", created_at: 1 }, new Uint8Array(32).fill(2))];
  relay.slow = ["invitations", "messages:2", "messages:3"];
  const channels = ["c1"];
  let ready = false;
  void client.watchInvitations((added) => client.watchMessages([...(channels.push(...added), channels)], () => {})).then(() => (ready = true));
  const after = async (...data: unknown[]) => (relay.out(data), await vi.advanceTimersByTimeAsync(0), ready);
  await after(...invited("c2"));
  expect(await after("EOSE", "invitations")).toBe(false);
  // Someone invites this user meanwhile, and one request replaces the other.
  expect(await after(...invited("c3"))).toBe(false);
  expect(await after("EOSE", "messages:2")).toBe(false);
  expect(await after("EOSE", "messages:3")).toBe(true);
});

it("reconnects when the relay stops in the middle of the past messages", async () => {
  relay.slow = ["messages:1"];
  const { closed } = await connected();
  let lost = false;
  void closed.then(() => (lost = true));
  await vi.advanceTimersByTimeAsync(14_000);
  relay.out(["EVENT", "messages:1", finalizeEvent({ kind: 9, tags: [["h", "c1"]], content: "Old", created_at: 1 }, new Uint8Array(32).fill(2))]);
  await vi.advanceTimersByTimeAsync(14_000);
  expect(lost).toBe(false); // still sending
  await vi.advanceTimersByTimeAsync(1_000);
  expect(lost).toBe(true);
});
