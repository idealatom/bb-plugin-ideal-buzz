// What the client makes of a relay that confirms, refuses or stays silent. The socket is a fake.
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BuzzClient } from "./buzz.js";

const relay = vi.hoisted(() => ({
  events: [] as any[],
  answer: (_event: any): { ok?: [boolean, string]; copy?: boolean } => ({ ok: [true, ""], copy: true }),
}));

vi.mock("ws", () => ({
  default: class extends EventEmitter {
    #subs: string[] = [];
    constructor() {
      super();
      queueMicrotask(() => this.#out(["AUTH", "challenge"]));
    }
    #out(data: unknown) { this.emit("message", JSON.stringify(data)); }
    terminate() { this.emit("close"); }
    send(json: string) {
      const [verb, a] = JSON.parse(json);
      if (verb === "AUTH") this.#out(["OK", a.id, true, ""]);
      if (verb === "REQ") {
        this.#subs.push(a);
        this.#out(["EOSE", a]);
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

it("says that an unconfirmed message may have arrived, and reconnects to find out", async () => {
  const { client, closed } = await connected();
  relay.answer = () => ({});
  const result = expect(say(client)).rejects.toThrow("may have arrived");
  await vi.advanceTimersByTimeAsync(15_000);
  await result;
  await closed;
  expect(relay.events).toHaveLength(1);
});
