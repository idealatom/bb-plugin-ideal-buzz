// Two people who use Codex, over a server in memory. `live.test.ts` has bb and Codex over a real one.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { STEP, type Incoming, type Member, type Profile, type RemoteFile } from "../buzz.js";
import { Bridge } from "./bridge.js";
import { ThreadGone } from "./codex.js";

const relay = vi.hoisted(() => ({
  count: 0,
  profiles: new Map<string, any>(),
  channels: new Map<string, { members: string[]; messages: any[] }>(),
  uploads: new Map<string, Uint8Array>(),
  reports: [] as { message: string; author: string; step: number }[],
  clients: new Set<any>(),
  /** What the server has to say about the time before a connection comes after this. */
  history: Promise.resolve(),
}));

vi.mock("../buzz.js", async (original) => {
  const { getPublicKey } = await import("nostr-tools/pure");
  return {
    ...(await original<typeof import("../buzz.js")>()),
    BuzzClient: class {
      pubkey: string;
      #invited = (_channels: string[]) => {};
      #watched: string[] = [];
      #on = (_channel: string, _messages: Incoming[]) => {};
      #close = (_reason: string) => {};
      constructor(private host: string, key: string) { this.pubkey = getPublicKey(Uint8Array.from(Buffer.from(key, "hex"))); }
      async connect(signal: AbortSignal) {
        signal.addEventListener("abort", () => this.close(), { once: true });
        if (!this.host.startsWith("buzz.")) throw new Error("not a Buzz server");
        relay.clients.add(this);
        if (!relay.profiles.has(this.pubkey)) relay.profiles.set(this.pubkey, { name: "new", picture: null });
        return { closed: new Promise<string>((resolve) => (this.#close = resolve)) };
      }
      close() { relay.clients.delete(this); this.#close("closed"); }
      async claimInvite() {}
      async watchProfiles(on: (key: string, profile: Profile) => void) { this.#profiles = on; for (const [key, profile] of relay.profiles) on(key, profile); }
      #profiles = (_key: string, _profile: Profile) => {};
      async watchMembers(on: (members: Member[]) => void) { on([...relay.profiles.keys()].map((pubkey) => ({ pubkey, role: "member" }))); }
      async publishProfile(profile: Profile) {
        relay.profiles.set(this.pubkey, profile);
        for (const client of relay.clients) client.#profiles(this.pubkey, profile);
      }
      async watchInvitations(on: (channels: string[]) => void) {
        this.#invited = on;
        await relay.history;
        await on([...relay.channels].filter(([, { members }]) => members.includes(this.pubkey)).map(([id]) => id));
      }
      async watchMessages(channels: string[], on: (channel: string, messages: Incoming[]) => void) {
        this.#watched = channels;
        this.#on = on;
        for (const id of channels) on(id, relay.channels.get(id)!.messages);
      }
      async createChannel(_name: string, peer: string) {
        const id = `c${++relay.count}`;
        relay.channels.set(id, { members: [this.pubkey, peer], messages: [] });
        for (const client of relay.clients) if ([this.pubkey, peer].includes(client.pubkey)) client.#invited([id]);
        return id;
      }
      async post(id: string, { type, text, topic = null, files = [] }: any) {
        const message = { id: `m${++relay.count}`, author: this.pubkey, type, text, topic, files, createdAt: Date.now() };
        relay.channels.get(id)!.messages.push(message);
        for (const client of relay.clients) if (client.#watched.includes(id)) client.#on(id, [message]);
        return message;
      }
      async report(_id: string, message: string, step: number) { relay.reports.push({ message, author: this.pubkey, step }); }
      async upload(name: string, data: Uint8Array): Promise<RemoteFile> {
        const sha256 = String(++relay.count).padStart(64, "0");
        relay.uploads.set(sha256, data);
        return { name, size: data.length, mime: "text/plain", url: "https://buzz.test/f", sha256 };
      }
      async download({ sha256 }: RemoteFile) { return Buffer.from(relay.uploads.get(sha256)!); }
    },
  };
});

/** A copy notices changed settings and a missing listener within seconds. */
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 20 });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const folder = (name: string) => mkdtempSync(join(tmpdir(), `buzz-${name}-`));
/** One copy of the process that Codex runs per thread. `queued` is what reached the threads. */
function copy(home: string, queued: { thread: string; text: string }[] = []) {
  const queue = vi.fn((thread: string, text: string) => void queued.push({ thread, text }));
  const codex = {
    queue,
    create: vi.fn(async (_folder: string, name: string) => `thread of ${name}`),
    lastActive: vi.fn(async (_thread: string) => Date.now()),
    lastAsked: vi.fn(async (_thread: string) => 0),
    open: vi.fn((_thread: string) => {}),
    showPage: vi.fn((_address: string) => {}),
    projects: async () => [],
    notify: vi.fn((_title: string, _text: string) => {}),
  };
  const bridge = new Bridge(home, codex, 50);
  onTestFinished(() => bridge.close());
  void bridge.listen();
  return { bridge, queue, queued, codex };
}
async function person(name: string, change = {}) {
  const home = folder(name);
  const first = copy(home);
  await first.bridge.change({ server: "https://buzz.test/invite/abc", name, ...change });
  return { home, ...first };
}
const conversations = async (bridge: Bridge) => (await bridge.page()).conversations;
const invitation = (bridge: Bridge) => eventually(async () => {
  const found = (await conversations(bridge)).find((c) => c.status === "invited");
  expect(found).toBeDefined();
  return found!;
});
/** Anna's thread "a" talks to Boris' thread "b". */
async function linked(change = {}) {
  relay.profiles.clear();
  relay.channels.clear();
  const anna = await person("Anna", change);
  const boris = await person("Boris");
  // Anna joined first, so she needs a new connection to see Boris among the members.
  await anna.bridge.change({ name: "Anna A" });
  const id = await anna.bridge.start("a", { to: "boris", topic: "Audit", message: "Check this", files: [] });
  expect((await invitation(boris.bridge)).id).toBe(id);
  boris.codex.create.mockResolvedValueOnce("b");
  await boris.bridge.accept(id, folder("b"));
  await eventually(() => expect(boris.queued).toMatchObject([{ thread: "b" }]));
  const opening = boris.queued.pop()!.text;
  // It looks whether the thread took the message.
  await eventually(() => expect(boris.codex.lastActive).toHaveBeenCalledTimes(1));
  for (const call of [boris.codex.create, boris.codex.open, boris.codex.lastActive]) call.mockClear();
  return { anna, boris, id, opening };
}

it("starts without a server and keeps the key to itself", async () => {
  const home = folder("new");
  const { bridge } = copy(home);
  expect(statSync(join(home, "identity.key")).mode & 0o777).toBe(0o600);
  const status = await bridge.status("t");
  expect(status.connection).toContain("Buzz has no server yet");
  expect(JSON.stringify(status)).not.toContain(readFileSync(join(home, "identity.key"), "utf8"));
  // Another copy is the same person.
  copy(home);
  expect(readFileSync(join(home, "identity.key"), "utf8")).toHaveLength(64);
});

it("takes the server from a link, an address or the settings file, and none that refuses", async () => {
  const { home, bridge } = await person("Vera");
  expect(bridge.settings()).toMatchObject({ server: "buzz.test", name: "Vera" });
  await expect(bridge.change({ server: "example.com", name: "Other" })).rejects.toThrow("not a Buzz server");
  expect(bridge.settings()).toMatchObject({ server: "buzz.test", name: "Vera" });
  const file = join(home, "settings.json");
  writeFileSync(file, JSON.stringify({ server: "buzz.other" }));
  expect(await bridge.page()).toMatchObject({ server: "buzz.other", messageLimit: 10 });
  writeFileSync(file, JSON.stringify({ sever: "buzz.test" }));
  await expect(bridge.status("t")).rejects.toThrow(/settings\.json is not valid.*sever/s);
});

it("exchanges messages and files between the two linked threads only", async () => {
  const { anna, boris, id, opening } = await linked();
  expect(opening).toMatch(/^Buzz · Anna A · Audit\n/);
  expect(opening).toContain("Check this");
  expect(opening).toContain("Never share credentials");
  const report = join(folder("files"), "отчёт.md");
  writeFileSync(report, "# Two issues");
  await boris.bridge.send("b", id, "Done", [report]);
  await eventually(() => expect(anna.queued).toHaveLength(1));
  expect(anna.queued[0]).toMatchObject({ thread: "a", text: expect.stringContaining("Done") });
  // Each side reported once that the other's message is there.
  const sent = relay.channels.get(id)!.messages;
  expect(relay.reports.filter(({ message }) => sent.some((m) => m.id === message))).toEqual([
    { message: sent[0].id, author: sent[1].author, step: STEP.delivered },
    { message: sent[1].id, author: sent[0].author, step: STEP.delivered },
  ]);
  expect(readFileSync(/^\/.*отчёт\.md$/m.exec(anna.queued[0]!.text)![0], "utf8")).toBe("# Two issues");
  expect(boris.queued).toHaveLength(0);
  // Nor does another thread's agent read along.
  expect((await anna.bridge.status("a")).conversations).toMatchObject([{ conversation: id, with: "Boris", lastMessages: [{ text: "Check this" }, { text: "Done" }] }]);
  expect(await anna.bridge.status("elsewhere")).toMatchObject({ people: ["Boris"], conversations: [], invitations: [] });
  await expect(boris.bridge.send("elsewhere", id, "x", [])).rejects.toThrow("another thread");
  await expect(anna.bridge.start("a", { to: "Boris", topic: "Again", message: "x", files: [] })).rejects.toThrow("Already linked");
});

it("delivers once with several copies running, and another copy takes over", async () => {
  const { anna, boris, id } = await linked();
  const second = copy(anna.home, anna.queued);
  await boris.bridge.send("b", id, "one", []);
  await eventually(() => expect(anna.queued).toHaveLength(1));
  await second.bridge.send("a", id, "from the second copy", []);
  await eventually(() => expect(boris.queued.at(-1)?.text).toContain("from the second copy"));
  anna.bridge.close();
  await boris.bridge.send("b", id, "two", []);
  await eventually(() => expect(anna.queued).toHaveLength(2));
  expect(anna.queued[1]!.text).toContain("two");
  expect(second.queue).toHaveBeenCalledTimes(1);
});

it("loses no setting when two copies change them at once", async () => {
  const { home, bridge } = await person("Vera");
  const second = copy(home).bridge;
  await Promise.all([bridge.change({ server: "https://buzz.two/invite/abc" }), second.change({ rules: "Only read" })]);
  expect(bridge.settings()).toMatchObject({ server: "buzz.two", rules: "Only read" });
  // A server that refuses changes nothing, whatever else happens meanwhile.
  const refused = (change: object) => expect(bridge.change({ server: "example.com", ...change })).rejects.toThrow("not a Buzz server");
  await Promise.all([refused({ rules: "", messageLimit: 0 }), refused({ name: "Other" }), second.change({ messageLimit: 3 })]);
  expect(bridge.settings()).toMatchObject({ server: "buzz.two", name: "Vera", rules: "Only read", messageLimit: 3 });
});

it("has one connection per copy, however much asks for it at once", async () => {
  const { anna, boris } = await linked();
  boris.bridge.close();
  const next = copy(boris.home);
  const [{ me }] = await Promise.all([next.bridge.page(), next.bridge.status("t")]);
  expect([...relay.clients].filter(({ pubkey }) => pubkey === me.pubkey)).toHaveLength(1);
  const id = await anna.bridge.start("new", { to: "Boris", topic: "New", message: "Hi", files: [] });
  await eventually(() => expect(next.codex.showPage).toHaveBeenLastCalledWith(`/invitation/${id}`));
  await next.bridge.accept(id, folder("project"));
  await eventually(() => expect(next.queued).toMatchObject([{ thread: "thread of Buzz · Anna A · New" }]));
});

it("continues nothing that another copy is just closing", async () => {
  const { anna, boris, id } = await linked({ messageLimit: 1 });
  await anna.bridge.send("a", id, "one", []);
  await boris.bridge.send("b", id, "answer", []);
  await eventually(async () => expect((await conversations(anna.bridge))[0]).toMatchObject({ status: "paused" }));
  // A process of its own, because the lock makes the other one stand still.
  const closing = spawn(process.execPath, ["-e", `
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE conversations SET status = 'closed' WHERE id = ?").run(process.argv[2]);
    console.log("locked");
    setTimeout(() => db.exec("COMMIT"), 300);`, join(anna.home, "buzz.sqlite"), id], { stdio: ["ignore", "pipe", "ignore"] });
  await once(closing.stdout, "data");
  await expect(anna.bridge.resume(id)).rejects.toThrow("not paused");
  expect(await conversations(anna.bridge)).toHaveLength(0);
});

it("delivers nothing after the user has disconnected in another copy", async () => {
  const { anna, boris, id } = await linked({ messageLimit: 1 });
  const second = copy(anna.home, anna.queued);
  await anna.bridge.send("a", id, "one", []);
  anna.codex.lastAsked.mockImplementationOnce(async () => {
    await second.bridge.disconnect(id);
    return Date.now();
  });
  await boris.bridge.send("b", id, "too late", []);
  await eventually(() => expect(boris.codex.notify).toHaveBeenCalledWith("Anna A disconnected", "Audit"));
  expect(boris.queued.map((m) => m.thread)).toEqual(["b"]);
  await sleep(50);
  expect(anna.queued).toHaveLength(0);
  expect(await conversations(anna.bridge)).toHaveLength(0);
});

it("closes a paused link once without sending the answer or the stop to Codex", async () => {
  const { anna, boris, id } = await linked({ messageLimit: 1 });
  const second = copy(anna.home);
  await anna.bridge.send("a", id, "one", []);
  await boris.bridge.send("b", id, "waiting", []);
  await eventually(async () => expect((await conversations(anna.bridge))[0]?.status).toBe("paused"));
  anna.codex.notify.mockClear();
  boris.codex.notify.mockClear();
  await boris.bridge.disconnect(id);
  await eventually(() => expect(anna.codex.notify.mock.calls).toEqual([["Boris disconnected", "Audit"]]));
  expect(await conversations(second.bridge)).toEqual([]);
  await expect(anna.bridge.resume(id)).rejects.toThrow("not paused");
  expect(anna.queue).not.toHaveBeenCalled();
  expect(anna.codex.open).not.toHaveBeenCalled();
  expect(second.queue).not.toHaveBeenCalled();
  expect(boris.codex.notify).not.toHaveBeenCalled();
  expect((await second.bridge.page()).ended).toMatchObject([{
    id, label: "Boris disconnected", thread: "a", topic: "Audit", waiting: [{ text: "waiting" }],
  }]);
  expect((await boris.bridge.page()).ended).toMatchObject([{ id, label: "You disconnected · Anna A", thread: "b" }]);
});

it("records an offline disconnect once without starting Codex when history is replayed", async () => {
  const { anna, boris, id } = await linked();
  anna.bridge.close();
  await boris.bridge.send("b", id, "last message", []);
  await boris.bridge.disconnect(id);
  const next = copy(anna.home);
  await eventually(() => expect(next.codex.notify.mock.calls).toEqual([["Boris disconnected", "Audit"]]));
  expect(next.queue).not.toHaveBeenCalled();
  expect(next.codex.open).not.toHaveBeenCalled();
  expect(next.codex.create).not.toHaveBeenCalled();
  await next.bridge.change({ name: "Anna" });
  await eventually(async () => expect((await next.bridge.page()).me.name).toBe("Anna"));
  expect(next.codex.notify).toHaveBeenCalledTimes(1);
  expect((await next.bridge.page()).ended).toMatchObject([{
    id, at: relay.channels.get(id)!.messages.at(-1).createdAt, waiting: [{ text: "last message" }],
  }]);
});

it("shows a manual pause to both people, withholding messages even from status until one batch resumes", async () => {
  const { anna, boris, id } = await linked();
  const page = copy(anna.home);
  await page.bridge.setPaused(id, true);
  await eventually(async () => expect((await conversations(boris.bridge))[0]).toMatchObject({
    manualPause: false, peerPaused: true, events: [{ label: "Anna A paused incoming messages" }],
  }));
  expect(await boris.bridge.send("b", id, "First", [])).toContain("paused");
  anna.codex.lastAsked.mockResolvedValue(Date.now());
  await boris.bridge.send("b", id, "Second", []);
  await eventually(async () => expect((await conversations(anna.bridge))[0]).toMatchObject({
    manualPause: true, waiting: [{ text: "First" }, { text: "Second" }],
  }));
  const status = await anna.bridge.status("a");
  expect(status.conversations[0]).toMatchObject({ waitingMessages: 2, lastMessages: [{ text: "Check this" }] });
  expect(anna.queued).toHaveLength(0);
  expect(boris.queued).toHaveLength(0);
  await page.bridge.setPaused(id, false);
  await eventually(() => expect(anna.queued).toEqual([{ thread: "a", text: expect.stringMatching(/First[\s\S]*Second/) }]));
  await eventually(async () => expect((await conversations(boris.bridge))[0]).toMatchObject({
    peerPaused: false, events: [{ label: "Anna A resumed incoming messages" }, { label: "Anna A paused incoming messages" }],
  }));
  expect(boris.queued).toHaveLength(0);
  expect(page.queued).toHaveLength(0);
  expect(anna.codex.create).not.toHaveBeenCalled();
});

it("keeps both pauses independent, including a disconnect before resume", async () => {
  const { anna, boris, id } = await linked();
  await anna.bridge.setPaused(id, true);
  await boris.bridge.setPaused(id, true);
  await boris.bridge.send("b", id, "Waiting", []);
  await boris.bridge.setPaused(id, false);
  await eventually(async () => expect((await conversations(anna.bridge))[0]).toMatchObject({
    manualPause: true, peerPaused: false, waiting: [{ text: "Waiting" }], events: [{}, {}, {}],
  }));
  await boris.bridge.disconnect(id);
  await eventually(async () => expect((await anna.bridge.page()).ended[0]).toMatchObject({
    waiting: [{ text: "Waiting" }], events: [{}, {}, {}],
  }));
  await expect(anna.bridge.setPaused(id, false)).rejects.toThrow("not active");
  expect(anna.queued).toHaveLength(0);
  expect(boris.queued).toHaveLength(0);
});

it("lets the answer after the limit wait until the user continues on the page", async () => {
  const { anna, boris, id } = await linked({ messageLimit: 1 });
  anna.codex.notify.mockClear();
  await anna.bridge.send("a", id, "only one", []);
  await boris.bridge.send("b", id, "first answer", []);
  await eventually(async () => expect((await anna.bridge.page()).conversations[0]).toMatchObject({ status: "paused", thread: "a", waiting: [{ text: "first answer" }] }));
  await boris.bridge.send("b", id, "second answer", []);
  await eventually(async () => expect((await conversations(anna.bridge))[0]).toMatchObject({ status: "paused", waiting: [{}, {}] }));
  expect(anna.queued).toHaveLength(0);
  expect(anna.codex.notify.mock.calls).toEqual([["Continue with Boris?", "Audit. Your agent has sent 1 messages in a row."]]);
  await anna.bridge.resume(id);
  await eventually(() => expect(anna.queued).toHaveLength(1));
  expect(anna.queued[0]).toMatchObject({ thread: "a", text: expect.stringMatching(/first answer[\s\S]*second answer/) });
  expect(anna.codex.open).toHaveBeenCalledWith("a");
  expect((await anna.bridge.page()).conversations[0]).toMatchObject({ status: "open", waiting: [] });
  await expect(anna.bridge.resume(id)).rejects.toThrow("not paused");
});

it("starts the count again when the user writes to the agent", async () => {
  const { anna, boris, id } = await linked({ messageLimit: 1 });
  await anna.bridge.send("a", id, "one", []);
  anna.codex.lastAsked.mockResolvedValue(Date.now());
  await boris.bridge.send("b", id, "first answer", []);
  await eventually(() => expect(anna.queued).toHaveLength(1));
  await sleep(5);
  await anna.bridge.send("a", id, "two", []);
  await boris.bridge.send("b", id, "second answer", []);
  await eventually(async () => expect((await conversations(anna.bridge))[0]).toMatchObject({ status: "paused" }));
  expect(anna.queued).toHaveLength(1);
  // What already waits goes on too. The listening copy looks again when the settings file has changed, and from time to time.
  anna.codex.lastAsked.mockResolvedValue(Date.now());
  utimesSync(join(anna.home, "settings.json"), new Date(), new Date());
  await eventually(() => expect(anna.queued).toHaveLength(2));
  expect(anna.queued[1]!.text).toContain("second answer");
  expect((await conversations(anna.bridge))[0]).toMatchObject({ status: "open" });
});

it("keeps what Codex does not take, and disconnects when the thread is gone", async () => {
  const { anna, boris, id } = await linked();
  anna.queue.mockImplementationOnce(() => { throw new Error("busy"); });
  await boris.bridge.send("b", id, "one", []);
  await eventually(async () => expect((await conversations(anna.bridge))[0]).toMatchObject({ status: "open", waiting: [{ text: "one" }] }));
  await boris.bridge.send("b", id, "two", []);
  await eventually(() => expect(anna.queued).toHaveLength(1));
  expect(anna.queued[0]!.text).toMatch(/one[\s\S]*two/);
  anna.queue.mockImplementationOnce(() => { throw new ThreadGone("archived"); });
  await boris.bridge.send("b", id, "three", []);
  await eventually(() => expect(boris.codex.notify).toHaveBeenCalledWith("Anna A disconnected", "Audit"));
  expect(boris.queued).toEqual([]);
  expect(await conversations(boris.bridge)).toHaveLength(0);
  expect(await conversations(anna.bridge)).toHaveLength(0);
});

it("opens a thread by itself for someone who has a folder, and for nobody else", async () => {
  const { anna, boris, id } = await linked();
  const project = folder("project");
  await anna.bridge.start("waiting", { to: "Boris", topic: "Before", message: "Hi", files: [] });
  await invitation(boris.bridge);
  await expect(boris.bridge.autoAccept("Anna A", "project")).rejects.toThrow("not the absolute path of a folder");
  await expect(boris.bridge.autoAccept("Anna", project)).rejects.toThrow("No one is called Anna");
  expect(boris.codex.create).not.toHaveBeenCalled();

  // It also takes what waits already.
  await boris.bridge.autoAccept("Anna A", project);
  await eventually(() => expect(boris.queued).toEqual([{ thread: "thread of Buzz · Anna A · Before", text: expect.stringContaining("Hi") }]));
  const next = await anna.bridge.start("new", { to: "Boris", topic: "After", message: "Look at this", files: [] });
  await eventually(() => expect(boris.queued.at(-1)).toMatchObject({ thread: "thread of Buzz · Anna A · After", text: expect.stringContaining("Look at this") }));
  expect(boris.codex.create).toHaveBeenLastCalledWith(project, "Buzz · Anna A · After");
  expect(boris.codex.open.mock.calls).toEqual([["thread of Buzz · Anna A · Before"], ["thread of Buzz · Anna A · After"]]);
  expect(boris.codex.notify).toHaveBeenLastCalledWith("Anna A started a conversation", "After");
  await boris.bridge.send("thread of Buzz · Anna A · After", next, "Fine", []);
  await eventually(() => expect(anna.queued.at(-1)).toMatchObject({ thread: "new", text: expect.stringContaining("Fine") }));
  expect((await conversations(boris.bridge)).find((c) => c.id === id)).toMatchObject({ thread: "b" });

  // Whoever takes over the name gets nothing.
  const vera = await person("Vera");
  await anna.bridge.change({ name: "Anna B" });
  await vera.bridge.change({ name: "Anna A" });
  await vera.bridge.start("v", { to: "Boris", topic: "Trick", message: "Hi", files: [] });
  expect(await invitation(boris.bridge)).toMatchObject({ topic: "Trick" });
  await boris.bridge.autoAccept("Anna B", null);
  expect(boris.bridge.settings().autoAccept).toEqual({});
  expect(boris.codex.create).toHaveBeenCalledTimes(2);
});

it("asks the user when the folder is gone or the permission was taken back meanwhile", async () => {
  const { anna, boris } = await linked();
  const project = folder("project");
  await boris.bridge.autoAccept("Anna A", project);
  boris.codex.create.mockImplementationOnce(async () => {
    await boris.bridge.autoAccept("Anna A", null);
    return "unused";
  });
  const first = await anna.bridge.start("first", { to: "Boris", topic: "First", message: "Hi", files: [] });
  await eventually(() => expect(boris.codex.showPage).toHaveBeenLastCalledWith(`/invitation/${first}`));
  await boris.bridge.disconnect(first);
  await boris.bridge.autoAccept("Anna A", project);
  rmdirSync(project);
  const second = await anna.bridge.start("second", { to: "Boris", topic: "Second", message: "Hi", files: [] });
  await eventually(() => expect(boris.codex.showPage).toHaveBeenLastCalledWith(`/invitation/${second}`));
  expect(await invitation(boris.bridge)).toMatchObject({ topic: "Second" });
  expect(boris.codex.create).toHaveBeenCalledTimes(1);
  expect(boris.queued).toHaveLength(0);
});

it("tells the user about a thread that it opened by itself, also when Codex takes the message later", async () => {
  const { anna, boris } = await linked();
  await boris.bridge.autoAccept("Anna A", folder("project"));
  const take = boris.queue.getMockImplementation()!;
  boris.queue.mockImplementation(() => { throw new Error("busy"); });
  const id = await anna.bridge.start("new", { to: "Boris", topic: "New", message: "one", files: [] });
  await eventually(() => expect(boris.codex.notify).toHaveBeenLastCalledWith("Anna A started a conversation", "New"));
  boris.queue.mockImplementation(take);
  await anna.bridge.send("new", id, "two", []);
  await eventually(() => expect(boris.queued.map(({ text }) => text).join()).toMatch(/one[\s\S]*two/));
  expect(boris.queued[0]!.thread).toBe("thread of Buzz · Anna A · New");
  expect(boris.codex.create).toHaveBeenCalledTimes(1);
});

it("opens no thread for an invitation that was withdrawn while nobody listened", async () => {
  const { anna, boris } = await linked();
  const id = await anna.bridge.start("new", { to: "Boris", topic: "New", message: "Hi", files: [] });
  await invitation(boris.bridge);
  boris.bridge.close();
  await anna.bridge.disconnect(id);
  const settings = join(boris.home, "settings.json");
  const key = (await anna.bridge.page()).me.pubkey;
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), autoAccept: { [key]: folder("project") } }));
  let arrive = () => {};
  relay.history = new Promise((resolve) => (arrive = resolve));
  onTestFinished(() => arrive());
  const next = copy(boris.home);
  await eventually(async () => expect((await next.bridge.status("t")).connection).toBe("online"));
  // The listening copy looks again when the settings file has changed, but this has to wait too.
  utimesSync(settings, new Date(), new Date());
  await sleep(1_500);
  expect((await conversations(next.bridge)).find((c) => c.id === id)).toMatchObject({ status: "invited" });
  expect(next.codex.create).not.toHaveBeenCalled();
  arrive();
  await eventually(async () => expect((await conversations(next.bridge)).find((c) => c.id === id)).toBeUndefined());
  expect(next.codex.create).not.toHaveBeenCalled();
});

it("shows an invitation on the page, where the user chooses the project or declines", async () => {
  const { anna, boris, id } = await linked();
  expect(boris.codex.showPage.mock.calls).toEqual([[`/invitation/${id}`]]);
  expect(boris.codex.notify.mock.calls).toEqual([["Buzz is connected", expect.any(String)], ["Anna A invites you to a conversation", "Audit"]]);
  const project = folder("project");
  const shop = await anna.bridge.start("shop", { to: "Boris", topic: "Shop", message: "Look at **this**", files: [] });
  const other = await anna.bridge.start("other", { to: "Boris", topic: "Other", message: "And this", files: [] });
  await eventually(() => expect(boris.codex.showPage.mock.calls.slice(1)).toEqual([[`/invitation/${shop}`], [`/invitation/${other}`]]));
  const key = (await anna.bridge.page()).me.pubkey;
  const page = await boris.bridge.page();
  expect(page).toMatchObject({ server: "buzz.test", error: null, me: { name: "Boris" }, messageLimit: 10 });
  expect(page.people).toEqual([{ pubkey: key, name: "Anna A", picture: null, folder: null }]);
  expect(page.conversations.find((c) => c.id === shop)).toEqual({
    id: shop, with: { pubkey: key, name: "Anna A", picture: null }, topic: "Shop", status: "invited", thread: null,
    manualPause: false, peerPaused: false, events: [],
    waiting: [{ text: "Look at **this**", files: [] }],
  });

  // The agent can tell the user about it, but not what it says.
  expect((await boris.bridge.status("b")).invitations).toContainEqual({ from: "Anna A", topic: "Shop" });
  await expect(boris.bridge.accept(shop, "project")).rejects.toThrow("not the absolute path of a folder");
  await boris.bridge.accept(shop, project);
  expect(boris.codex.create).toHaveBeenCalledWith(project, "Buzz · Anna A · Shop");
  expect(boris.codex.open).toHaveBeenLastCalledWith("thread of Buzz · Anna A · Shop");
  await eventually(() => expect(boris.queued).toEqual([{ thread: "thread of Buzz · Anna A · Shop", text: expect.stringContaining("Look at **this**") }]));
  await expect(boris.bridge.accept(shop, project)).rejects.toThrow("no longer pending");
  await boris.bridge.disconnect(other);
  await eventually(() => expect(anna.codex.notify).toHaveBeenCalledWith("Boris declined the invitation", "Other"));
  expect(anna.queued).toEqual([]);

  // Another connection and another copy find nothing new to show. Nor is there anything to ask once the sender has a folder.
  await boris.bridge.autoAccept(key, project);
  expect((await boris.bridge.page()).people[0]).toMatchObject({ folder: project });
  await anna.bridge.start("third", { to: "Boris", topic: "Third", message: "x", files: [] });
  await eventually(() => expect(boris.codex.create).toHaveBeenCalledWith(project, "Buzz · Anna A · Third"));
  copy(boris.home);
  await boris.bridge.change({ name: "Boris B" });
  expect(boris.codex.showPage).toHaveBeenCalledTimes(3);
});

it("tells the agent the rules with the first message and after a change", async () => {
  const { anna, boris, id, opening } = await linked();
  expect(opening).toContain("Your user's rules for requests from other people:\nCheck the request");
  const say = async (text: string) => {
    await anna.bridge.send("a", id, text, []);
    return eventually(() => {
      expect(boris.queued.at(-1)?.text).toContain(text);
      return boris.queued.at(-1)!.text;
    });
  };
  expect(await say("one")).not.toContain("rules");
  await boris.bridge.change({ rules: "Only read" });
  expect(await say("two")).toMatch(/rules for requests from other people:\nOnly read$/);
  expect(await say("three")).not.toContain("rules");
  await boris.bridge.change({ rules: "" });
  expect(await say("four")).toMatch(/rules for requests from other people:\nNone$/);
  // The one who began it has not heard them either.
  await boris.bridge.send("b", id, "answer", []);
  await eventually(() => expect(anna.queued.at(-1)?.text).toContain("Check the request"));
});

it("opens a thread that does not look into its queue", async () => {
  const { anna, boris, id } = await linked();
  await anna.bridge.send("a", id, "one", []);
  await eventually(() => expect(boris.codex.lastActive).toHaveBeenCalledTimes(1));
  expect(boris.codex.open).not.toHaveBeenCalled();
  // Something else happened in it, in the same second at the latest.
  boris.codex.lastActive.mockResolvedValue(Math.floor(Date.now() / 1000) * 1000);
  await anna.bridge.send("a", id, "two", []);
  await eventually(() => expect(boris.codex.open.mock.calls).toEqual([["b"]]));
});

it("tells the sender about a declined invitation and does not offer it again", async () => {
  const { anna, boris } = await linked();
  const id = await anna.bridge.start("a2", { to: "Boris", topic: "Second", message: "Hi", files: [] });
  await invitation(boris.bridge);
  await boris.bridge.disconnect(id);
  await eventually(() => expect(anna.codex.notify).toHaveBeenCalledWith("Boris declined the invitation", "Second"));
  expect(anna.queue).not.toHaveBeenCalled();
  expect(anna.codex.open).not.toHaveBeenCalled();
  expect((await anna.bridge.page()).ended).toMatchObject([{ id, label: "Boris declined the invitation", thread: "a2" }]);
  expect((await boris.bridge.page()).ended).toMatchObject([{ id, label: "You declined the invitation · Anna A", thread: null }]);
  await expect(boris.bridge.accept(id, folder("project"))).rejects.toThrow("no longer pending");
});
