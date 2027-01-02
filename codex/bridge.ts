// One person's Buzz, shared by all their Codex threads. Codex runs a copy of this process for each open thread.
// They share a folder: every copy sends for its own thread, and one of them listens for all.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { getPublicKey } from "nostr-tools/pure";
import { z } from "zod";
import { BuzzClient, parseInvite, pauseMessage, type Incoming, type Member } from "../buzz.js";
import { DEFAULT_RULES, SENT_WHILE_PAUSED, pauseLabel, stopLabel, stopText, type PromptMessage } from "../prompts.js";
import { Store, type ConversationRow, type MessageRow } from "../store.js";
import { ThreadGone, type Codex } from "./codex.js";
import { heading, incomingPrompt } from "./prompts.js";

const settingsSchema = z.object({
  /** Address of the Buzz server, such as buzz.example.com. */
  server: z.string().nullable().default(null),
  /** The user's name in Buzz. Without one, the name the server knows stays. */
  name: z.string().trim().min(1).max(60).nullable().default(null),
  /** What the agent is told about other people's requests. */
  rules: z.string().default(DEFAULT_RULES),
  /** Messages the agent may send until the next answer waits for the user; 0 for no limit. */
  messageLimit: z.number().int().min(0).default(10),
  /** Folders by the public key of a person whose invitations open a thread there without asking. Names can be taken by others. */
  autoAccept: z.record(z.string().regex(/^[0-9a-f]{64}$/), z.string()).default({}),
}).strict();
export type Settings = z.infer<typeof settingsSchema>;

/** What the Buzz page shows. */
export type Person = { pubkey: string; name: string; picture: string | null };
export type Talk = {
  id: string; with: Person; topic: string; status: ConversationRow["status"]; thread: string | null;
  manualPause: boolean; peerPaused: boolean;
  events: { label: string; at: number }[];
  /** What the agent does not have yet. */
  waiting: { text: string; files: string[] }[];
};
export type PageState = Pick<Settings, "server" | "rules" | "messageLimit"> & {
  /** Why there is no connection. */
  error: string | null;
  me: Person;
  /** `folder` is where their invitations open a thread without asking. */
  people: (Person & { folder: string | null })[];
  conversations: Talk[];
  ended: (Pick<Talk, "id" | "topic" | "thread" | "waiting" | "events"> & { label: string; at: number })[];
};

type Link = {
  server: string; name: string | null; client: BuzzClient; members: Member[];
  /** Once people and names are here. Fails if the server does not let the user in. */
  ready: Promise<void>;
  closed: Promise<string>; ended: boolean;
  /** Whether everything that happened while this was offline is in the store. Only the listening copy gets there. */
  caughtUp: boolean;
};

const RETRY_MS = [1_000, 3_000, 10_000, 30_000];
/** How often a copy that does not listen checks whether it has to take over. */
const TAKEOVER_MS = 3_000;
/** How often to look again at messages that Codex did not take or that wait after the limit. */
const REDELIVER_MS = 15_000;
/** How often the listening copy looks for changed settings. */
const SETTINGS_MS = 1_000;
/** An open thread takes a message from the queue within ten seconds. */
const WAKE_MS = 15_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());
/** The relay's clock counts in seconds. */
const thisSecond = () => Math.floor(Date.now() / 1000) * 1000;

/** `store.ts` runs on bb's storage. Node's SQLite has the same calls. */
function openStore(db: DatabaseSync, defaults: Settings): Store {
  const migrate = (_: unknown, steps: string[]) => {
    db.exec("BEGIN IMMEDIATE");
    const { user_version: done } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    for (const step of steps.slice(done)) db.exec(step);
    db.exec(`PRAGMA user_version = ${steps.length}`);
    db.exec("COMMIT");
  };
  return new Store({ database: () => db, migrate } as unknown as BbPluginApi["storage"], defaults);
}

export class Bridge {
  readonly settingsPath: string;
  #home: string;
  #codex: Codex;
  #wakeMs: number;
  #key: string;
  #me: string;
  #db: DatabaseSync;
  #store: Store;
  #link: Link | null = null;
  #stop = new AbortController();
  /** Everything that arrives is handled one after another. */
  #arrivals: Promise<unknown> = Promise.resolve();
  #watched = new Set<string>();

  constructor(home: string, codex: Codex, wakeMs = WAKE_MS) {
    this.#home = home;
    this.#codex = codex;
    this.#wakeMs = wakeMs;
    this.settingsPath = join(home, "settings.json");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const keyPath = join(home, "identity.key");
    // Two copies may start at once. The first one's key counts.
    if (!existsSync(keyPath))
      try {
        writeFileSync(keyPath, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    this.#key = readFileSync(keyPath, "utf8").trim();
    this.#me = getPublicKey(Uint8Array.from(Buffer.from(this.#key, "hex")));
    this.#db = new DatabaseSync(join(home, "buzz.sqlite"));
    // The other copies write too. One holds the database while Codex takes a message, for up to 30 seconds.
    this.#db.exec("PRAGMA busy_timeout = 40000; PRAGMA journal_mode = WAL");
    this.#alone(() => existsSync(this.settingsPath) || this.#write(settingsSchema.parse({})));
    this.#store = openStore(this.#db, this.settings());
  }

  /** Read anew each time: the user and the other copies may change the file. */
  settings(): Settings {
    try {
      return settingsSchema.parse(JSON.parse(readFileSync(this.settingsPath, "utf8")));
    } catch (error) {
      const reason = error instanceof z.ZodError ? z.prettifyError(error) : (error as Error).message;
      throw new Error(`${this.settingsPath} is not valid: ${reason}`);
    }
  }
  /** Changes what is in the file by then. */
  #save(change: (now: Settings) => Partial<Settings>): void {
    this.#alone(() => {
      const now = this.settings();
      this.#write(settingsSchema.parse({ ...now, ...change(now) }));
    });
  }
  /** In one go, as the other copies read the file at any time. */
  #write(settings: Settings): void {
    const draft = `${this.settingsPath}.new`;
    writeFileSync(draft, `${JSON.stringify(settings, null, 2)}\n`);
    renameSync(draft, this.settingsPath);
  }

  /** Runs a step that no other copy gets between. It cannot wait for anything. */
  #alone<T>(step: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = step();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.#stop.abort();
  }
  #log(error: unknown): void {
    if (!this.#stop.signal.aborted) console.error(`[buzz] ${error instanceof Error ? error.message : error}`);
  }

  // ---- The server ----

  /** The connection to the server in the settings, kept while this process lives. */
  async #connect(): Promise<Link> {
    const { server, name } = this.settings();
    let link = this.#link;
    if (!link || link.ended || link.server !== server || link.name !== name) {
      link?.client.close();
      if (!server) throw new Error("Buzz has no server yet. Your user connects to one on the Buzz page in the Codex app.");
      // Kept before anything is awaited, so that whoever asks meanwhile gets the same one.
      this.#link = link = this.#open(server, name);
    }
    await link.ready;
    return link;
  }

  #open(server: string, name: string | null): Link {
    const client = new BuzzClient(server, this.#key);
    const connected = client.connect(this.#stop.signal);
    const closed = connected.then((connection) => connection.closed);
    const lost = closed.then((reason) => Promise.reject(new Error(`${server}: ${reason}`)));
    const link: Link = {
      server, name, client, members: [], closed, ended: false, caughtUp: false,
      ready: connected.then(async () => {
        await Promise.race([lost, Promise.all([
          client.watchProfiles((pubkey, profile) => this.#store.setProfile(server, pubkey, profile)),
          client.watchMembers((members) => (link.members = members)),
        ])]);
        const profile = this.#store.profile(server, this.#me);
        const mine = { name: name ?? profile?.name ?? userInfo().username, picture: profile?.picture ?? null };
        if (profile?.name === mine.name) return;
        await client.publishProfile(mine);
        this.#store.setProfile(server, this.#me, mine);
      }),
    };
    lost.catch(() => (link.ended = true));
    link.ready.catch(() => client.close());
    return link;
  }

  #person = (server: string | null, pubkey: string): Person =>
    ({ pubkey, name: this.#nameOf(server, pubkey), picture: this.#store.profile(server, pubkey)?.picture ?? null });
  /** Calls the user, who may be in another app. */
  #notify(title: string, text: string): void {
    try {
      this.#codex.notify(title, text);
    } catch (error) {
      this.#log(error);
    }
  }
  #nameOf = (server: string | null, pubkey: string) => this.#store.profile(server, pubkey)?.name ?? `${pubkey.slice(0, 8)}…`;

  // ---- Receiving ----

  /** Listens for all threads as long as this process lives. Only one copy does so at a time. */
  async listen(): Promise<void> {
    const { signal } = this.#stop;
    // A lock in a file of its own. The system lets go of it when the process ends, however it ends.
    const lock = new DatabaseSync(join(this.#home, "listener.sqlite"));
    while (!signal.aborted) {
      try {
        lock.exec("BEGIN EXCLUSIVE");
        break;
      } catch {
        await sleep(TAKEOVER_MS);
      }
    }
    if (signal.aborted) return lock.close();

    let changed = () => {};
    const savedAt = () => statSync(this.settingsPath, { throwIfNoEntry: false })?.mtimeMs;
    // Taken before the settings are read for the first time, so that no change is missed.
    let seen = savedAt();
    const settingsTimer = setInterval(() => {
      const now = savedAt();
      if (now === seen) return;
      seen = now;
      changed();
      if (this.#link) void this.#connect().catch((error) => this.#log(error));
      // Someone who may open threads now can have an invitation waiting. Also see `#hurry`.
      this.#inOrder(() => this.#deliverAll());
    }, SETTINGS_MS).unref();
    const deliveryTimer = setInterval(() => this.#inOrder(() => this.#deliverAll()), REDELIVER_MS).unref();
    signal.addEventListener("abort", () => {
      clearInterval(settingsTimer);
      clearInterval(deliveryTimer);
      lock.close();
    }, { once: true });

    let failures = 0;
    while (!signal.aborted) {
      const settingsChanged = new Promise<void>((resolve) => (changed = resolve));
      try {
        if (this.settings().server) {
          const link = await this.#connect();
          failures = 0;
          await Promise.race([link.closed, this.#follow(link)]);
          throw new Error(`${link.server}: ${await link.closed}`);
        }
        await settingsChanged;
      } catch (error) {
        this.#log(error);
        await Promise.race([settingsChanged, sleep(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]!)]);
      }
    }
  }

  /** Has the listening copy deliver at once what it would only see with the next `REDELIVER_MS`. */
  #hurry(): void {
    const now = new Date();
    utimesSync(this.settingsPath, now, now);
  }

  #inOrder(step: () => unknown): void {
    this.#arrivals = this.#arrivals.then(step).catch((error) => this.#log(error));
  }

  async #follow(link: Link): Promise<void> {
    this.#watched = new Set();
    // Also names the channels that this person opened, from whichever thread.
    await link.client.watchInvitations(async (channels) => {
      const added = channels.filter((id) => !this.#watched.has(id) && this.#store.conversation(id)?.status !== "closed");
      if (added.length === 0) return;
      for (const id of added) this.#watched.add(id);
      await link.client.watchMessages([...this.#watched], (id, messages) => this.#inOrder(() => this.#receive(link, id, messages)));
    });
    this.#inOrder(() => {
      link.caughtUp = true;
      return this.#deliverAll();
    });
  }

  async #receive(link: Link, id: string, messages: Incoming[]): Promise<void> {
    const { server } = link;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid Buzz conversation ID");
    const added = !this.#store.conversation(id);
    if (added) {
      const start = messages.find((m) => m.type === "start");
      // Without a start by someone else, this identity began the conversation in another place.
      if (!start || start.author === this.#me) return;
      this.#store.addConversation({
        id, host: server, peer: start.author, topic: (start.topic ?? "Conversation").slice(0, 200),
        direction: "in", status: "invited", rules: "",
        work_thread_id: null, plain_since: null, created_at: start.createdAt,
      });
    }
    for (const message of messages) {
      const row = this.#existing(id);
      if (row.status === "closed" || row.host !== server) break;
      const mine = message.author === this.#me;
      if (!mine && message.author !== row.peer) continue;
      // The relay replays history. Only accept ordinary chat from the linked peer since consent.
      if (message.plain && (mine || row.plain_since === null || message.createdAt < row.plain_since)) continue;
      this.#store.addMessage(id, message, mine);
      if (message.type !== "stop") continue;
      // No alert for our own echo or an invitation already withdrawn when first seen.
      if (mine || added) this.#store.close(id);
      break;
    }
    await this.#report(link, id).catch((error) => this.#log(error));
    await this.#deliver(id).catch((error) => this.#log(error));
    const { status, peer, topic } = this.#existing(id);
    if (!added || status !== "invited") return;
    this.#notify(`${this.#nameOf(server, peer)} invites you to a conversation`, topic);
    this.#codex.showPage(`/invitation/${id}`);
  }

  /** Shows the sender that their messages are here. Codex does not tell when its agent works on them. */
  async #report({ client }: Link, id: string): Promise<void> {
    if (this.#existing(id).status === "closed") return;
    for (const message of this.#store.unreported(id, this.#me)) {
      await client.report(id, message.id, message.step);
      this.#store.setReported(message.id, message.step);
    }
  }

  /** Not before `caughtUp`: an invitation may have been withdrawn, or a conversation ended. */
  async #deliverAll(): Promise<void> {
    const { server } = this.settings();
    const link = this.#link;
    if (!link?.caughtUp || link.ended || link.server !== server) return;
    for (const { id, host } of this.#store.conversations())
      if (host === server) await this.#deliver(id).catch((error) => this.#log(error));
  }

  /** Puts what is new into the thread's queue. What Codex does not take stays new. */
  async #deliver(id: string): Promise<void> {
    const invited = this.#existing(id);
    if (invited.status === "closed") return;
    const fresh = this.#store.messages(id, true);
    if (fresh.length === 0) return;
    const stop = fresh.find((m) => m.type === "stop");
    if (stop) {
      if (this.#store.close(id)) this.#notify(stopLabel(this.#nameOf(invited.host, invited.peer), stop.text), invited.topic);
      return;
    }
    const row = invited.status === "invited" ? await this.#autoAccept(invited) : invited;
    const threadId = row.work_thread_id;
    if (!threadId || row.status === "invited" || this.#store.pauses(id, this.#me).manualPause) return;
    const peer = this.#nameOf(row.host, row.peer);
    const { messageLimit, rules } = this.settings();
    const atLimit = (since: number) => this.#store.countSince(id, this.#me, since) >= messageLimit;
    try {
      // Since the user has clicked Continue, and since they have written to the agent.
      const pause = messageLimit > 0 && atLimit(row.continued_at) && atLimit(await this.#codex.lastAsked(threadId));
      if (pause && row.status === "paused") return;
      const prompt = pause ? null : incomingPrompt(peer, row, await this.#withFiles(row, fresh), rules);
      const done = this.#alone(() => {
        // Meanwhile the user may have ended it or clicked Continue, which another copy handles.
        if (this.#existing(id).status !== row.status || this.#store.pauses(id, this.#me).manualPause) return false;
        if (prompt === null) this.#store.update(id, { status: "paused" });
        else {
          this.#codex.queue(threadId, prompt);
          this.#store.markHandled(fresh.map((m) => m.id));
          this.#store.update(id, { status: "open", rules });
        }
        return true;
      });
      if (!done) return;
      // The agent does not learn of a pause: that would cost a turn.
      if (pause) this.#notify(`Continue with ${peer}?`, `${row.topic}. Your agent has sent ${messageLimit} messages in a row.`);
      else if (row !== invited) this.#codex.open(threadId);
      else this.#wake(threadId);
    } catch (error) {
      if (!(error instanceof ThreadGone)) throw error;
      this.#log(error);
      await this.disconnect(id);
    }
  }

  /** Opens a thread for an invitation from someone whom the user has given a folder. */
  async #autoAccept(row: ConversationRow): Promise<ConversationRow> {
    const allowed = () => this.settings().autoAccept[row.peer];
    const folder = allowed();
    if (!folder) return row;
    const opened = await this.#openIn(folder, row, () => allowed() === folder);
    if (opened !== row) this.#notify(`${this.#nameOf(row.host, row.peer)} started a conversation`, row.topic);
    return opened;
  }

  /** Links an invitation to a new thread in the folder. */
  async #openIn(folder: string, row: ConversationRow, allowed = () => true): Promise<ConversationRow> {
    // Codex would also start a thread in a folder that is gone.
    this.#checkFolder(folder);
    const threadId = await this.#codex.create(folder, heading(this.#nameOf(row.host, row.peer), row));
    return this.#alone(() => {
      // Meanwhile the user may have answered it by hand, or no longer lets this person in.
      if (this.#existing(row.id).status !== "invited" || !allowed()) return row;
      this.#store.update(row.id, { status: "open", work_thread_id: threadId, plain_since: thisSecond() });
      return this.#existing(row.id);
    });
  }

  /** A thread that is not open does not look into its queue. The app has to open it. */
  #wake(threadId: string): void {
    const queued = thisSecond();
    void sleep(this.#wakeMs).then(async () => {
      // By then, a turn that took the message is past that second.
      if (!this.#stop.signal.aborted && (await this.#codex.lastActive(threadId)) <= queued) this.#codex.open(threadId);
    }).catch((error) => this.#log(error));
  }

  /** Downloads the files that have no local copy and names them all. */
  async #withFiles(row: ConversationRow, messages: MessageRow[]): Promise<PromptMessage[]> {
    const result: PromptMessage[] = [];
    for (const message of messages) {
      const lines: string[] = [];
      const files = [...message.files];
      for (const [index, file] of files.entries())
        try {
          if (!file.path) {
            const { client } = await this.#on(row);
            // A folder of its own keeps the name as it was, also next to another file with that name.
            const directory = join(this.#home, "files", row.id, file.sha256.slice(0, 8));
            const path = join(directory, file.name);
            const data = await client.download(file);
            await mkdir(directory, { recursive: true });
            await writeFile(path, data);
            files[index] = { ...file, path };
          }
          lines.push(files[index]!.path!);
        } catch (error) {
          lines.push(`${file.name} (not downloaded: ${(error as Error).message})`);
        }
      if (files.length > 0) this.#store.setFiles(message.id, files);
      result.push({ text: message.text, files: lines });
    }
    return result;
  }

  // ---- What the user and the agent can do ----

  #existing(id: string): ConversationRow {
    const row = this.#store.conversation(id);
    if (!row) throw new Error("There is no such conversation.");
    return row;
  }
  /** The connection to the server that a conversation runs on. */
  async #on({ host }: ConversationRow): Promise<Link> {
    const { server } = this.settings();
    if (host !== server) throw new Error(`This conversation runs on ${host}, and Buzz is set to ${server ?? "no server"}.`);
    return this.#connect();
  }
  #linked(threadId: string, id: string): ConversationRow {
    const row = this.#existing(id);
    if (row.work_thread_id !== threadId) throw new Error("This conversation belongs to another thread.");
    if (row.status !== "open" && row.status !== "paused") throw new Error(`This conversation is ${row.status}.`);
    return row;
  }
  async #upload(client: BuzzClient, paths: string[]) {
    const files = [];
    for (const path of paths) {
      if (!isAbsolute(path)) throw new Error(`Give an absolute path, not ${path}`);
      files.push(await client.upload(basename(path), new Uint8Array(await readFile(path))));
    }
    return files;
  }

  /** `server` may be an invite link. Nothing changes if the server does not let the user in. */
  async change({ server, ...rest }: Partial<Settings>): Promise<void> {
    const now = this.settings();
    // Refuses a wrong value before it uses up the invite.
    const next = settingsSchema.parse({ ...now, ...rest });
    if (server) {
      const { host, code } = parseInvite(server.trim());
      if (code) await new BuzzClient(host, this.#key).claimInvite(code);
      next.server = host;
    }
    const moved = next.server !== now.server;
    const link = next.server && (moved || next.name !== now.name) ? this.#open(next.server, next.name) : null;
    await link?.ready;
    this.#save(() => ({ ...rest, ...(moved && { server: next.server }) }));
    if (!link) return;
    this.#link?.client.close();
    this.#link = link;
    // The first one makes macOS ask for permission, now that the user is here.
    if (moved) this.#notify("Buzz is connected", "Invitations will show up like this.");
  }

  #checkFolder(folder: string): void {
    if (!(isAbsolute(folder) && statSync(folder, { throwIfNoEntry: false })?.isDirectory())) throw new Error(`${folder} is not the absolute path of a folder.`);
  }

  /** From now on this person's invitations open a thread in the folder by themselves; without a folder they wait again. */
  async autoAccept(person: string, folder: string | null): Promise<void> {
    if (folder !== null) this.#checkFolder(folder);
    const { pubkey } = this.#find(await this.#connect(), person);
    this.#save(({ autoAccept: { [pubkey]: _, ...others } }) => ({ autoAccept: folder === null ? others : { ...others, [pubkey]: folder } }));
  }

  /** What a thread's agent may know. What people write in other threads stays there. */
  async status(threadId: string) {
    const { server } = this.settings();
    const link = await this.#connect().catch((error: Error) => error);
    const online = !(link instanceof Error);
    const current = this.#store.conversations().filter(({ host, status }) => host === server && status !== "closed");
    return {
      connection: online ? "online" : link.message,
      me: this.#nameOf(server, this.#me),
      people: online ? link.members.filter((m) => m.pubkey !== this.#me).map((m) => this.#nameOf(link.server, m.pubkey)) : [],
      conversations: current.filter((row) => row.work_thread_id === threadId).map((row) => {
        const { manualPause, peerPaused } = this.#store.pauses(row.id, this.#me);
        const chat = this.#store.messages(row.id).filter((m) => m.type === "say" || m.type === "start");
        return {
          conversation: row.id,
          with: this.#nameOf(row.host, row.peer),
          topic: row.topic,
          status: manualPause ? "manually paused" : row.status,
          ...(peerPaused && { peerPaused }),
          waitingMessages: chat.filter((m) => !m.handled).length,
          lastMessages: chat.filter((m) => m.handled).slice(-3).map((m) => ({
            from: m.author === row.peer ? "them" : "you", text: m.text.slice(0, 2_000), files: m.files.map((f) => f.name),
          })),
        };
      }),
      invitations: current.filter(({ status }) => status === "invited").map((row) => ({ from: this.#nameOf(row.host, row.peer), topic: row.topic })),
    };
  }

  async page(): Promise<PageState> {
    const { server, rules, messageLimit, autoAccept } = this.settings();
    const link = await this.#connect().catch((error: Error) => error);
    const online = !(link instanceof Error);
    const pauses = (id: string, peer: string) => {
      const { manualPause, peerPaused, events } = this.#store.pauses(id, this.#me);
      return {
        manualPause, peerPaused,
        events: events.map(({ created_at, author, type }) => ({
          label: pauseLabel(author === this.#me ? "You" : this.#nameOf(server, peer), type === "pause"), at: created_at,
        })),
      };
    };
    return {
      server, rules, messageLimit,
      error: online ? null : link.message,
      me: this.#person(server, this.#me),
      people: online
        ? link.members.filter((m) => m.pubkey !== this.#me).map(({ pubkey }) => ({ ...this.#person(server, pubkey), folder: autoAccept[pubkey] ?? null }))
        : [],
      conversations: this.#store.conversations().filter(({ host, status }) => host === server && status !== "closed").map((row) => ({
        id: row.id, with: this.#person(server, row.peer), topic: row.topic, status: row.status, thread: row.work_thread_id,
        ...pauses(row.id, row.peer),
        waiting: this.#store.messages(row.id, true).map((m) => ({ text: m.text, files: m.files.map((f) => f.name) })),
      })),
      ended: this.#store.endings(server).map(({ id, topic, peer, work_thread_id, author, text, created_at, waiting }) => {
        const name = this.#nameOf(server, peer);
        const label = author === this.#me ? `${stopLabel("You", text)} · ${name}` : stopLabel(name, text);
        return { id, topic, thread: work_thread_id, label, at: created_at, waiting, events: pauses(id, peer).events };
      }),
    };
  }

  /** By name, or by public key. No name is as long as a key. */
  #find({ server, members }: Link, name: string): Member {
    const people = members.filter((m) => m.pubkey !== this.#me);
    const matches = people.filter((m) => m.pubkey === name || this.#nameOf(server, m.pubkey).toLowerCase() === name.trim().toLowerCase());
    if (matches.length === 1) return matches[0]!;
    const known = people.map((m) => this.#nameOf(server, m.pubkey)).join(", ") || "nobody yet";
    throw new Error(`${matches.length === 0 ? "No one" : "More than one person"} is called ${name}. People in Buzz: ${known}`);
  }

  async start(threadId: string, { to, topic, message, files }: { to: string; topic: string; message: string; files: string[] }): Promise<string> {
    const link = await this.#connect();
    const { server, client } = link;
    const peer = this.#find(link, to).pubkey;
    const linked = this.#store.linkedConversation(threadId, peer, server);
    if (linked) throw new Error(`Already linked to ${to} in conversation ${linked.id}. Nothing sent. Use buzz_send to continue.`);
    const attached = await this.#upload(client, files);
    const id = await client.createChannel(topic, peer);
    // Stored first, so that the listening copy knows where a quick reply belongs.
    this.#store.addConversation({
      id, host: server, peer, topic, direction: "out", status: "open", rules: "",
      work_thread_id: threadId, plain_since: thisSecond(), created_at: Date.now(),
    });
    try {
      this.#store.addMessage(id, await client.post(id, { type: "start", topic, text: message, files: attached }), true);
    } catch (error) {
      throw new Error(`${(error as Error).message} This thread stays linked in conversation ${id} until your user disconnects it on the Buzz page.`);
    }
    return id;
  }

  async send(threadId: string, id: string, message: string, files: string[]): Promise<string> {
    const { client } = await this.#on(this.#linked(threadId, id));
    const attached = await this.#upload(client, files);
    // It may have ended during the upload.
    this.#linked(threadId, id);
    this.#store.addMessage(id, await client.post(id, { type: "say", text: message, files: attached }), true);
    return this.#store.pauses(id, this.#me).peerPaused ? SENT_WHILE_PAUSED : "Sent. An answer arrives here on its own, so do not wait or poll for it.";
  }

  /** Opens a new thread in the folder for an invitation. */
  async accept(id: string, folder: string): Promise<void> {
    const row = this.#existing(id);
    if (row.status !== "invited") throw new Error(`This invitation is no longer pending: the conversation is ${row.status}.`);
    await this.#on(row);
    const opened = await this.#openIn(folder, row);
    if (opened === row) throw new Error("This conversation has changed meanwhile.");
    this.#codex.open(opened.work_thread_id!);
    this.#hurry();
  }

  /** Only the page can change a manual pause. A reply in the thread can't lift it. */
  async setPaused(id: string, paused: boolean): Promise<void> {
    const { client } = await this.#on(this.#existing(id));
    const row = this.#existing(id);
    if (row.status !== "open" && row.status !== "paused") throw new Error("This conversation is not active.");
    if (this.#store.pauses(id, this.#me).manualPause === paused) return;
    const event = await client.post(id, pauseMessage(paused));
    this.#alone(() => {
      if (this.#existing(id).status !== "closed") this.#store.addMessage(id, event, true);
    });
    if (!paused) this.#hurry();
  }

  /** Lets a conversation paused by its limit go on. */
  async resume(id: string): Promise<void> {
    const threadId = this.#alone(() => {
      const { status, work_thread_id } = this.#existing(id);
      if (status !== "paused" || this.#store.pauses(id, this.#me).manualPause) throw new Error("This conversation is not paused by its limit.");
      this.#store.update(id, { status: "open", continued_at: Date.now() });
      return work_thread_id!;
    });
    this.#codex.open(threadId);
    this.#hurry();
  }

  /** Ends a conversation or declines an invitation, and tells the other person. */
  async disconnect(id: string): Promise<void> {
    const row = this.#existing(id);
    if (row.status === "closed") return;
    const { client } = await this.#on(row);
    const text = stopText(row.status === "invited");
    this.#store.addMessage(id, await client.post(id, { type: "stop", text }), true);
    this.#store.close(id);
  }
}
