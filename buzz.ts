// The Buzz relay as this plugin needs it: signed events over one WebSocket, files over HTTP.
import { createHash, randomUUID } from "node:crypto";
import { finalizeEvent, getPublicKey, verifyEvent, type NostrEvent } from "nostr-tools/pure";
import WebSocket from "ws";

const KIND = {
  profile: 0,
  reaction: 7,
  message: 9,
  addMember: 9000,
  createChannel: 9007,
  members: 13534,
  presence: 20001,
  auth: 22242,
  blossom: 24242,
  http: 27235,
  addedToChannel: 44100,
} as const;

export type MessageType = "start" | "say" | "stop";
export type RemoteFile = { name: string; size: number; mime: string; url: string; sha256: string };
export type Incoming = {
  id: string;
  author: string;
  type: MessageType;
  /** Untagged Buzz chat needs a local link before it can enter the thread. */
  plain?: true;
  topic: string | null;
  text: string;
  files: RemoteFile[];
  createdAt: number;
};
/** `picture` is a small image as a data URL; null when there is none. */
export type Profile = { name: string; picture: string | null };
export type Member = { pubkey: string; role: string };

/** How far a message got on the other side. */
export const STEP = { sent: 0, delivered: 1, working: 2, done: 3 } as const;
/** The other side reports each step as a reaction to the message, the first two the way Buzz's own agents do. */
const REACTIONS = ["", "👀", "💬", "✅"];
export type Report = { message: string; author: string; step: number };

const TIMEOUT_MS = 15_000;
/** The relay pings every 30 s; silence for longer means a dead link, e.g. after sleep. */
const SILENCE_MS = 75_000;
const HEARTBEAT_MS = 30_000;

const now = () => Math.floor(Date.now() / 1000);
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const tag = (event: NostrEvent, name: string) => event.tags.find((t) => t[0] === name)?.[1];

/** Accepts an invite link or a bare server address. */
export function parseInvite(text: string): { host: string; code: string | null } {
  const url = new URL(text.includes("://") ? text : `https://${text}`);
  const code = /^\/invite\/([^/]+)$/.exec(url.pathname)?.[1] ?? null;
  return { host: url.host, code };
}

/** A picture that is safe to show: an embedded bitmap, never an address to load from. */
export function parsePicture(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40_000) return null;
  return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(value) ? value : null;
}

/** A name that is safe as one path segment and that the relay accepts. */
export function safeFileName(name: string): string {
  const clean = name.replace(/[/\\\p{Cc}]/gu, "_").replace(/^\.+/, "_").slice(-100);
  return clean || "file";
}

function parseFile(imeta: string[]): RemoteFile | null {
  const field = (key: string) =>
    imeta.find((part) => part.startsWith(`${key} `))?.slice(key.length + 1);
  const [url, sha, mime, size] = [field("url"), field("x"), field("m"), Number(field("size"))];
  if (!url || !sha || !/^[0-9a-f]{64}$/.test(sha) || !mime || !Number.isFinite(size)) return null;
  return { url, sha256: sha, mime, size, name: safeFileName(field("filename") ?? "file") };
}

export function parseMessage(event: NostrEvent): Incoming | null {
  if (event.kind !== KIND.message || event.tags.filter(([key]) => key === "h").length !== 1) return null;
  const markers = event.tags.filter(([key]) => key === "bb");
  if (markers.length > 1) return null;
  const type = markers.length === 0 ? "say" : markers[0]![1];
  if (type !== "start" && type !== "say" && type !== "stop") return null;
  return {
    id: event.id,
    author: event.pubkey,
    type,
    ...(markers.length === 0 ? { plain: true as const } : {}),
    topic: tag(event, "bb-topic") ?? null,
    text: event.content,
    files: event.tags.filter((t) => t[0] === "imeta").flatMap((t) => parseFile(t.slice(1)) ?? []),
    createdAt: event.created_at * 1000,
  };
}

function parseReport(event: NostrEvent): Report | null {
  const message = tag(event, "e");
  const step = REACTIONS.indexOf(event.content);
  return event.kind === KIND.reaction && message && step > 0 ? { message, author: event.pubkey, step } : null;
}

export class BuzzClient {
  readonly pubkey: string;
  #key: Uint8Array;
  #host: string;
  #ws: WebSocket | null = null;
  /** What became of a sent event; null when the relay never said. */
  #acks = new Map<string, (ok: boolean | null, detail: string) => void>();
  #subs = new Map<string, { backlog: NostrEvent[] | null; on: (events: NostrEvent[]) => void | Promise<void>; loaded: (done: void | Promise<void>) => void; timer: NodeJS.Timeout }>();
  #messageSubs = 0;
  #onPresence?: (pubkey: string, sentAt: number) => void;
  #heartbeat?: NodeJS.Timeout;
  #lastHeartbeat?: string;

  constructor(host: string, secretKeyHex: string) {
    this.#host = host;
    this.#key = Uint8Array.from(Buffer.from(secretKeyHex, "hex"));
    this.pubkey = getPublicKey(this.#key);
  }

  #sign(kind: number, tags: string[][], content = ""): NostrEvent {
    return finalizeEvent({ kind, tags, content, created_at: now() }, this.#key);
  }

  /** Resolves once signed in. `closed` then settles with the reason the link ended. */
  async connect(signal: AbortSignal): Promise<{ closed: Promise<string> }> {
    const url = `wss://${this.#host}`;
    const ws = new WebSocket(url, { handshakeTimeout: TIMEOUT_MS });
    this.#ws = ws;
    let silence: NodeJS.Timeout;
    const alive = () => {
      clearTimeout(silence);
      silence = setTimeout(() => ws.terminate(), SILENCE_MS);
    };
    alive();
    const abort = () => ws.terminate();
    signal.addEventListener("abort", abort, { once: true });

    let lastError = "connection lost";
    const closed = new Promise<string>((resolve) => {
      // With several addresses to try, only the error of each one says what happened.
      ws.on("error", (error) => (lastError = error instanceof AggregateError ? error.errors[0].message : error.message));
      ws.on("close", () => {
        clearTimeout(silence);
        this.#stopPresence();
        for (const { timer } of this.#subs.values()) clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        for (const ack of this.#acks.values()) ack(null, lastError);
        this.#acks.clear();
        resolve(lastError);
      });
    });
    const signedIn = new Promise<void>((resolve, reject) => {
      ws.on("ping", alive);
      ws.on("message", (data) => {
        alive();
        const [type, a, b, c] = JSON.parse(String(data)) as [string, any, any, any];
        if (type === "AUTH") {
          const auth = this.#sign(KIND.auth, [["relay", url], ["challenge", a]]);
          this.#send("AUTH", auth).then(() => resolve(), reject);
        } else if (type === "OK" && this.#lastHeartbeat && a === this.#lastHeartbeat) {
          if (!b && !String(c).startsWith("duplicate:")) this.sharePresence(false);
        } else if (type === "OK") this.#acks.get(a)?.(b, c);
        else if (type === "EVENT") this.#receive(a, b);
        else if (type === "EOSE") this.#endOfBacklog(a);
        else if (type === "CLOSED" && a === "presence") this.#stopPresence();
        else if (type === "CLOSED" && this.#subs.has(a)) {
          // Without a subscription messages would go missing unnoticed; reconnecting repeats them.
          lastError = b;
          ws.terminate();
        }
      });
    });
    await Promise.race([
      signedIn,
      closed.then((reason) => Promise.reject(new Error(reason))),
    ]).catch((error: unknown) => {
      ws.terminate();
      throw error;
    });
    return { closed };
  }

  close(): void {
    this.#stopPresence();
    this.#ws?.terminate();
  }

  #receive(sub: string, event: NostrEvent): void {
    if (sub === "presence") {
      if (!this.#onPresence || event?.kind !== KIND.presence || event.content !== "online") return;
      if (event.pubkey === this.pubkey || !Number.isSafeInteger(event.created_at) || !verifyEvent(event)) return;
      if (event.tags.length !== 1 || tag(event, "relay") !== `wss://${this.#host}`) return;
      this.#onPresence(event.pubkey, event.created_at * 1000);
      return;
    }
    // Never let a heartbeat enter a backlog, invitation or thread, even if misrouted.
    if (!event || event.kind === KIND.presence) return;
    const entry = this.#subs.get(sub);
    if (!entry || !verifyEvent(event)) return;
    // Our own message coming back proves that the relay has it, even if its answer got lost.
    this.#acks.get(event.id)?.(true, "");
    if (entry.backlog) {
      entry.backlog.push(event);
      entry.timer.refresh();
    } else entry.on([event]);
  }

  #endOfBacklog(sub: string): void {
    const entry = this.#subs.get(sub);
    if (!entry?.backlog) return;
    const events = entry.backlog.sort((a, b) => a.created_at - b.created_at);
    entry.backlog = null;
    clearTimeout(entry.timer);
    entry.loaded(events.length > 0 ? entry.on(events) : undefined);
  }

  #send(verb: "AUTH" | "EVENT", event: NostrEvent): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        settle(null, "Buzz did not answer in time");
        this.#ws!.terminate();
      }, TIMEOUT_MS);
      const settle = (ok: boolean | null, detail: string) => {
        clearTimeout(timer);
        this.#acks.delete(event.id);
        // This relay refuses what it already has.
        if (ok || detail.startsWith("duplicate:")) resolve(detail);
        else if (ok === null && event.kind === KIND.message)
          reject(new Error(`${detail}. The message may have arrived all the same: if so, the conversation in Buzz shows it after the next connection. Do not repeat it before that is clear.`));
        else reject(new Error(detail));
      };
      this.#acks.set(event.id, settle);
      this.#ws!.send(JSON.stringify([verb, event]), (error) => {
        if (error) settle(null, error.message);
      });
    });
  }

  /**
   * Stored events arrive as one batch, oldest first, before this resolves; live ones arrive one by one.
   * A relay that stops halfway gets a new connection, as when it does not answer a message.
   */
  #subscribe(id: string, filters: object[], on: (events: NostrEvent[]) => void | Promise<void>): Promise<void> {
    return new Promise((loaded) => {
      const timer = setTimeout(() => this.#ws!.terminate(), TIMEOUT_MS);
      this.#subs.set(id, { backlog: [], on, loaded, timer });
      this.#ws!.send(JSON.stringify(["REQ", id, ...filters]));
    });
  }

  // Presence is optional and ephemeral. Neither REQ nor EVENT may arm the normal
  // reconnect timeouts: some relays never send EOSE or OK for these.
  #sendPresence(frame: unknown[]): void {
    try {
      this.#ws!.send(JSON.stringify(frame), (error) => {
        if (error) this.#stopPresence();
      });
    } catch {
      this.#stopPresence();
    }
  }

  watchPresence(on: (pubkey: string, sentAt: number) => void): void {
    if (this.#onPresence || this.#ws?.readyState !== WebSocket.OPEN) return;
    this.#onPresence = on;
    this.#sendPresence(["REQ", "presence", { kinds: [KIND.presence], limit: 0 }]);
  }

  sharePresence(enabled: boolean): void {
    if (!enabled) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = undefined;
      this.#lastHeartbeat = undefined;
      return;
    }
    if (!this.#onPresence || this.#heartbeat) return;
    const beat = () => {
      if (this.#ws?.readyState !== WebSocket.OPEN) return;
      // The same identity can join multiple relays. Bind the destination into the signature.
      const event = this.#sign(KIND.presence, [["relay", `wss://${this.#host}`]], "online");
      this.#lastHeartbeat = event.id;
      this.#sendPresence(["EVENT", event]);
    };
    this.#heartbeat = setInterval(beat, HEARTBEAT_MS);
    beat();
  }

  #stopPresence(): void {
    this.#onPresence = undefined;
    this.sharePresence(false);
  }

  watchMembers(on: (members: Member[]) => void): Promise<void> {
    return this.#subscribe("members", [{ kinds: [KIND.members] }], (events) => {
      const latest = events.at(-1)!;
      on(
        latest.tags
          .filter((t) => t[0] === "member" && t[1])
          .map((t) => ({ pubkey: t[1]!, role: t[2] ?? "member" })),
      );
    });
  }

  watchProfiles(on: (pubkey: string, profile: Profile) => void): Promise<void> {
    return this.#subscribe("profiles", [{ kinds: [KIND.profile] }], (events) => {
      for (const event of events) {
        try {
          const { name, picture } = JSON.parse(event.content) as Record<string, unknown>;
          if (typeof name === "string" && name.trim())
            on(event.pubkey, { name: name.trim().slice(0, 60), picture: parsePicture(picture) });
        } catch {
          // Someone else's malformed profile: they stay listed by key.
        }
      }
    });
  }

  /** Resolves once `on` is done with the invitations so far. */
  watchInvitations(on: (channels: string[]) => void | Promise<void>): Promise<void> {
    return this.#subscribe(
      "invitations",
      [{ kinds: [KIND.addedToChannel], "#p": [this.pubkey] }],
      (events) => on(events.flatMap((event) => tag(event, "h") ?? [])),
    );
  }

  /** One subscription for all channels, because the relay limits requests per second. */
  watchMessages(channels: string[], on: (channel: string, messages: Incoming[], reports: Report[]) => void): Promise<void> {
    const previous = `messages:${this.#messageSubs}`;
    const next = `messages:${++this.#messageSubs}`;
    // The relay limits what one filter finds, so reactions have their own and never displace a message.
    const filters = [KIND.message, KIND.reaction].map((kind) => ({ kinds: [kind], "#h": channels }));
    const loaded = this.#subscribe(next, filters, (events) => {
      const byChannel = new Map<string, NostrEvent[]>();
      for (const event of events) {
        const channel = tag(event, "h");
        if (channel) byChannel.set(channel, [...(byChannel.get(channel) ?? []), event]);
      }
      for (const [channel, events] of byChannel)
        on(channel, events.flatMap((event) => parseMessage(event) ?? []), events.flatMap((event) => parseReport(event) ?? []));
    });
    // Whoever still waits for the replaced subscription waits for this one, which gets the same messages.
    const replaced = this.#subs.get(previous);
    clearTimeout(replaced?.timer);
    replaced?.loaded(loaded);
    if (this.#subs.delete(previous)) this.#ws!.send(JSON.stringify(["CLOSE", previous]));
    return loaded;
  }

  async publishProfile({ name, picture }: Profile): Promise<void> {
    const content = JSON.stringify(picture ? { name, picture } : { name });
    await this.#send("EVENT", this.#sign(KIND.profile, [], content));
  }

  async createChannel(name: string, peer: string): Promise<string> {
    const channel = randomUUID();
    const channelTags = [
      ["h", channel],
      ["name", name.slice(0, 80)],
      ["visibility", "private"],
      ["channel_type", "stream"],
    ];
    await this.#send("EVENT", this.#sign(KIND.createChannel, channelTags));
    const memberTags = [["h", channel], ["p", peer], ["role", "member"]];
    await this.#send("EVENT", this.#sign(KIND.addMember, memberTags));
    return channel;
  }

  async post(
    channel: string,
    message: { type: MessageType; text: string; topic?: string; files?: RemoteFile[] },
  ): Promise<Incoming> {
    // Without a nonce, the same text twice in one second is one event.
    const tags = [["h", channel], ["bb", message.type], ["nonce", randomUUID()]];
    if (message.topic) tags.push(["bb-topic", message.topic]);
    for (const f of message.files ?? [])
      tags.push([
        "imeta", `url ${f.url}`, `m ${f.mime}`, `x ${f.sha256}`, `size ${f.size}`, `filename ${f.name}`,
      ]);
    const event = this.#sign(KIND.message, tags, message.text);
    await this.#send("EVENT", event);
    return parseMessage(event)!;
  }

  async report(channel: string, message: string, step: number): Promise<void> {
    await this.#send("EVENT", this.#sign(KIND.reaction, [["h", channel], ["e", message]], REACTIONS[step]));
  }

  async #api(path: string, body: object): Promise<any> {
    const url = `https://${this.#host}${path}`;
    const json = JSON.stringify(body);
    // Without a nonce, two equal requests in one second are one event, which the relay refuses as a replay.
    const tags = [["u", url], ["method", "POST"], ["payload", sha256(json)], ["nonce", randomUUID()]];
    const auth = this.#sign(KIND.http, tags);
    const response = await fetch(url, {
      method: "POST",
      body: json,
      headers: {
        "content-type": "application/json",
        authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString("base64")}`,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error ?? `Buzz answered ${response.status}`);
    return result;
  }

  async claimInvite(code: string): Promise<void> {
    await this.#api("/api/invites/claim", { code });
  }

  /** A link that lets one person in, valid for three days. */
  async createInvite(): Promise<string> {
    return (await this.#api("/api/invites", { max_uses: 1, ttl_secs: 3 * 24 * 3600 })).url;
  }

  #fileAuth(verb: "upload" | "get", sha: string): string {
    const tags = [["t", verb], ["x", sha], ["expiration", String(now() + 600)], ["server", this.#host]];
    const event = this.#sign(KIND.blossom, tags, verb);
    return `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64url")}`;
  }

  async upload(name: string, data: Uint8Array<ArrayBuffer>): Promise<RemoteFile> {
    const sha = sha256(data);
    const response = await fetch(`https://${this.#host}/upload`, {
      method: "PUT",
      body: data,
      headers: {
        "content-type": "application/octet-stream",
        "x-sha-256": sha,
        authorization: this.#fileAuth("upload", sha),
      },
    });
    if (!response.ok) throw new Error(`Upload of ${name} failed: ${(await response.text()).slice(0, 200)}`);
    const blob = (await response.json()) as { url: string; type: string; size: number };
    return { name: safeFileName(name), url: blob.url, mime: blob.type, size: blob.size, sha256: sha };
  }

  async download(file: RemoteFile): Promise<Buffer> {
    if (new URL(file.url).host !== this.#host) throw new Error("the file is on another server");
    const response = await fetch(file.url, {
      headers: { authorization: this.#fileAuth("get", file.sha256) },
    });
    if (!response.ok) throw new Error(`download failed with ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (sha256(data) !== file.sha256) throw new Error("the file arrived damaged");
    return data;
  }
}
