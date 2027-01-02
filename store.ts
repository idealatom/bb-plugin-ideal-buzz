import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { STEP, type Incoming, type MessageType, type Profile, type RemoteFile } from "./buzz.js";
import type { Conversation, DefaultTerms, SharedFile, Terms, ThreadMessage } from "./contract.js";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type ConversationRow = {
  id: string;
  host: string | null;
  peer: string;
  topic: string;
  direction: "out" | "in";
  status: "invited" | "open" | "paused" | "closed";
  rules: string;
  work_thread_id: string | null;
  plain_since: number | null;
  /** When the user last clicked Continue. The agent's earlier messages do not count for its limit. */
  continued_at: number;
  created_at: number;
  /** Cleared from the list. The row stays, or the server would bring an old invitation back. */
  hidden: 0 | 1;
};
export type StoredFile = RemoteFile & { path?: string };
export const shared = ({ name, size, path }: StoredFile): SharedFile => ({ name, size, path: path ?? null });
export type MessageRow = {
  id: string;
  conversation_id: string;
  author: string;
  type: MessageType;
  text: string;
  files: StoredFile[];
  created_at: number;
  /** Handed over to this side's agent. */
  handled: 0 | 1;
  /** How far it got on the side that received it. */
  step: number;
};

const MIGRATIONS = [
  `CREATE TABLE conversations (
    id TEXT PRIMARY KEY, peer TEXT NOT NULL, topic TEXT NOT NULL, direction TEXT NOT NULL,
    status TEXT NOT NULL, rules TEXT NOT NULL, notes TEXT NOT NULL, project_id TEXT,
    parent_thread_id TEXT, thread_id TEXT, sent INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE TABLE messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL,
    author TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL, files TEXT NOT NULL,
    created_at INTEGER NOT NULL, handled INTEGER NOT NULL)`,
  `ALTER TABLE conversations ADD COLUMN busy INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE conversations ADD COLUMN question TEXT`,
  // Old incoming workers were hidden. Never deliver new work to them. Keep historical links.
  `ALTER TABLE conversations ADD COLUMN work_thread_id TEXT`,
  `UPDATE conversations SET work_thread_id = CASE
      WHEN direction = 'out' THEN parent_thread_id
      WHEN status = 'closed' THEN thread_id END`,
  `UPDATE conversations SET status = 'invited'
     WHERE direction = 'in' AND status IN ('open', 'paused')`,
  // Old final reports are ordinary messages. Preserve the text, files and conversation history.
  `UPDATE messages SET type = 'say' WHERE type = 'done'`,
  `ALTER TABLE conversations ADD COLUMN plain_since INTEGER`,
  `UPDATE conversations SET plain_since = unixepoch() * 1000 WHERE status IN ('open', 'paused')`,
  `ALTER TABLE messages ADD COLUMN turn_id TEXT`,
  `ALTER TABLE messages ADD COLUMN after_seq INTEGER`,
  `CREATE TABLE people (
    pubkey TEXT PRIMARY KEY, project_id TEXT, rules TEXT, auto_accept INTEGER NOT NULL)`,
  `ALTER TABLE people ADD COLUMN message_limit INTEGER`,
  `ALTER TABLE conversations ADD COLUMN host TEXT`,
  `CREATE TABLE profiles (
    host TEXT NOT NULL, pubkey TEXT NOT NULL, name TEXT NOT NULL, picture TEXT, PRIMARY KEY (host, pubkey))`,
  `ALTER TABLE conversations ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0`,
  // A pause used to begin before there was anything to continue with. Now a waiting message begins it.
  `UPDATE conversations SET status = 'open' WHERE status = 'paused'`,
  // Replaces the counter `sent`, which only Continue set back. Everyone starts over.
  `ALTER TABLE conversations ADD COLUMN continued_at INTEGER NOT NULL DEFAULT 0`,
  `UPDATE conversations SET continued_at = unixepoch() * 1000`,
  // Nobody reports on messages from before.
  `ALTER TABLE messages ADD COLUMN step INTEGER NOT NULL DEFAULT 3`,
  // The step of a received message that its sender knows about.
  `ALTER TABLE messages ADD COLUMN reported INTEGER NOT NULL DEFAULT 3`,
];

export class Store {
  #db: Database;
  defaults: DefaultTerms;

  constructor(storage: BbPluginApi["storage"], defaults: DefaultTerms) {
    this.defaults = defaults;
    this.#db = storage.database();
    storage.migrate(this.#db, MIGRATIONS);
  }

  /** Conversations from before there could be several servers belong to the one in use then. */
  adoptConversations(host: string): void {
    this.#db.prepare("UPDATE conversations SET host = ? WHERE host IS NULL").run(host);
  }

  /** Profiles are kept, so that people have names while their server is not connected. */
  profile(host: string | null, pubkey: string): Profile | undefined {
    return this.#db.prepare("SELECT name, picture FROM profiles WHERE host = ? AND pubkey = ?").get(host, pubkey) as
      | Profile
      | undefined;
  }

  setProfile(host: string, pubkey: string, { name, picture }: Profile): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO profiles (host, pubkey, name, picture) VALUES (?, ?, ?, ?)")
      .run(host, pubkey, name, picture);
  }

  /** Other people's pictures by pubkey. Where someone has several, the active server's counts. */
  pictures(host: string | null, me: string): Record<string, string> {
    const rows = this.#db.prepare("SELECT pubkey, picture FROM profiles WHERE pubkey != ? ORDER BY host IS ?").all(me, host) as
      { pubkey: string; picture: string | null }[];
    const latest = new Map(rows.map(({ pubkey, picture }) => [pubkey, picture]));
    return Object.fromEntries([...latest].flatMap(([pubkey, picture]) => (picture ? [[pubkey, picture]] : [])));
  }

  terms(pubkey: string): Terms {
    const row = this.#db.prepare("SELECT * FROM people WHERE pubkey = ?").get(pubkey) as
      | { project_id: string | null; rules: string | null; auto_accept: 0 | 1; message_limit: number | null }
      | undefined;
    return {
      projectId: row?.project_id ?? null,
      autoAccept: row?.auto_accept === 1,
      rules: row?.rules ?? this.defaults.rules,
      messageLimit: row?.message_limit ?? this.defaults.messageLimit,
    };
  }

  /** Values set to their default are not stored, so that a change of the default reaches everyone. */
  setTerms(pubkey: string, { projectId, autoAccept, rules, messageLimit }: Partial<Terms>): void {
    this.#db.prepare("INSERT OR IGNORE INTO people (pubkey, auto_accept) VALUES (?, 0)").run(pubkey);
    const set = (column: string, value: string | number | null) =>
      this.#db.prepare(`UPDATE people SET ${column} = ? WHERE pubkey = ?`).run(value, pubkey);
    if (projectId !== undefined) set("project_id", projectId);
    if (autoAccept !== undefined) set("auto_accept", autoAccept ? 1 : 0);
    if (rules !== undefined) set("rules", rules === this.defaults.rules ? null : rules);
    if (messageLimit !== undefined) set("message_limit", messageLimit === this.defaults.messageLimit ? null : messageLimit);
  }

  conversations(): ConversationRow[] {
    return this.#db
      .prepare("SELECT * FROM conversations ORDER BY created_at DESC")
      .all() as ConversationRow[];
  }

  conversation(id: string): ConversationRow | undefined {
    return this.#db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as
      | ConversationRow
      | undefined;
  }

  linkedConversation(threadId: string, peer: string, host: string): ConversationRow | undefined {
    return this.#db.prepare(
      "SELECT * FROM conversations WHERE work_thread_id = ? AND peer = ? AND host = ? AND status IN ('open', 'paused')",
    ).get(threadId, peer, host) as ConversationRow | undefined;
  }

  addConversation(row: Omit<ConversationRow, "hidden" | "continued_at">): void {
    this.#db
      .prepare(
        `INSERT INTO conversations (id, host, peer, topic, direction, status, rules, notes, work_thread_id, plain_since, created_at)
         VALUES (@id, @host, @peer, @topic, @direction, @status, @rules, '', @work_thread_id, @plain_since, @created_at)`,
      )
      .run(row);
  }

  update(id: string, change: Partial<Omit<ConversationRow, "id">>): void {
    const columns = Object.keys(change).map((key) => `${key} = @${key}`);
    this.#db
      .prepare(`UPDATE conversations SET ${columns.join(", ")} WHERE id = @id`)
      .run({ ...change, id });
  }

  /** Only the first copy to close a conversation notifies. Undelivered text stays in history. */
  close(id: string): boolean {
    return this.#db.prepare("UPDATE conversations SET status = 'closed' WHERE id = ? AND status != 'closed'").run(id).changes > 0;
  }

  /** False when the message is already here: the relay repeats history on every connect. */
  addMessage(conversationId: string, message: Incoming, mine: boolean, anchor?: { turnId: string; seq: number }): boolean {
    const pauseEvent = message.type === "pause" || message.type === "resume";
    const step = message.type === "stop" || pauseEvent ? STEP.done : mine ? STEP.sent : STEP.delivered;
    const result = this.#db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, conversation_id, author, type, text, files, created_at, handled, turn_id, after_seq, step, reported)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id, conversationId, message.author, message.type, message.text,
        JSON.stringify(message.files), message.createdAt, mine || pauseEvent ? 1 : 0,
        anchor?.turnId ?? null, anchor?.seq ?? null, step, step === STEP.done ? step : STEP.sent,
      );
    if (result.changes && mine && message.type === "resume") {
      this.#db.prepare(
        "UPDATE conversations SET continued_at = ?, status = 'open' WHERE id = ? AND status IN ('open','paused') AND continued_at < ?",
      ).run(message.createdAt, conversationId, message.createdAt);
    }
    return result.changes > 0;
  }

  /** A manual pause belongs to its author. The other side can never lift it. */
  pauses(id: string, me: string) {
    const events = this.#db.prepare(
      `SELECT author, type, created_at FROM messages WHERE conversation_id = ? AND type IN ('pause','resume')
       ORDER BY created_at DESC, seq DESC`,
    ).all(id) as { author: string; type: "pause" | "resume"; created_at: number }[];
    return {
      manualPause: events.find((m) => m.author === me)?.type === "pause",
      peerPaused: events.find((m) => m.author !== me)?.type === "pause",
      events,
    };
  }

  threadMessages(threadId: string, me: string): ThreadMessage[] {
    const rows = this.#db.prepare(
      `SELECT m.id, m.conversation_id AS conversationId, m.author, m.type, m.handled, substr(m.text, 1, 600) AS text, m.files,
              m.created_at AS createdAt, m.turn_id AS turnId, m.after_seq AS afterSeq
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.work_thread_id = ? ORDER BY m.seq`,
    ).all(threadId) as (Omit<ThreadMessage, "files" | "mine" | "afterMessageId"> & { files: string; author: string; handled: number })[];
    const lastCard = new Map<string, string>();
    return rows.map(({ author, files, handled, ...row }) => {
      const mine = author === me;
      // Older disconnects were delivered as turns and already have a row of their own.
      const silent = row.type === "pause" || row.type === "resume" || (row.type === "stop" && !mine && !handled);
      if ((row.type === "say" || row.type === "start") && (mine ? row.turnId !== null : handled)) lastCard.set(row.conversationId, row.id);
      return {
        ...row, mine,
        afterMessageId: silent ? lastCard.get(row.conversationId) ?? null : null,
        files: (JSON.parse(files) as StoredFile[]).map(shared),
      };
    });
  }

  /** Codex has no transcript outside its turns. Keep replies that never reached a turn with the closing event. */
  endings(host: string | null) {
    type Entry = Pick<ConversationRow, "id" | "peer" | "topic" | "work_thread_id"> &
      Pick<MessageRow, "author" | "text" | "created_at">;
    const rows = this.#db.prepare(
      `SELECT c.id, c.peer, c.topic, c.work_thread_id, m.author, m.text, m.created_at, m.type, m.files
       FROM conversations c JOIN messages m ON m.conversation_id = c.id
       WHERE c.host = ? AND c.status = 'closed' AND (m.type = 'stop' OR (m.type = 'say' AND m.handled = 0))
       ORDER BY m.seq`,
    ).all(host) as (Entry & { type: "stop" | "say"; files: string })[];
    type Waiting = { text: string; files: string[] }[];
    const waiting = new Map<string, Waiting>();
    const ended = new Map<string, Entry & { waiting: Waiting }>();
    for (const { type, files, ...row } of rows) {
      const replies = waiting.get(row.id) ?? [];
      if (type === "stop") ended.set(row.id, { ...row, waiting: replies });
      else {
        replies.push({ text: row.text, files: (JSON.parse(files) as StoredFile[]).map((f) => f.name) });
        waiting.set(row.id, replies);
      }
    }
    return [...ended.values()].reverse();
  }

  messages(conversationId: string, unhandledOnly = false): MessageRow[] {
    const rows = this.#db
      .prepare(`SELECT * FROM messages WHERE conversation_id = ? ${unhandledOnly ? "AND handled = 0" : ""} ORDER BY seq`)
      .all(conversationId) as (Omit<MessageRow, "files"> & { files: string })[];
    return rows.map((row) => ({ ...row, files: JSON.parse(row.files) }));
  }

  message(id: string): MessageRow | undefined {
    const row = this.#db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as
      | (Omit<MessageRow, "files"> & { files: string })
      | undefined;
    return row && { ...row, files: JSON.parse(row.files) };
  }

  /** Handled messages from a server whose files have no local copy yet. */
  withoutFiles(host: string): MessageRow[] {
    const rows = this.#db.prepare(
      `SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.host = ? AND m.handled = 1 AND m.files != '[]'`,
    ).all(host) as (Omit<MessageRow, "files"> & { files: string })[];
    return rows
      .map((row) => ({ ...row, files: JSON.parse(row.files) as StoredFile[] }))
      .filter((row) => row.files.some((file) => !file.path));
  }

  setFiles(messageId: string, files: StoredFile[]): void {
    this.#db.prepare("UPDATE messages SET files = ? WHERE id = ?").run(JSON.stringify(files), messageId);
  }

  markHandled(ids: string[]): void {
    const statement = this.#db.prepare("UPDATE messages SET handled = 1 WHERE id = ?");
    for (const id of ids) statement.run(id);
  }

  /** Steps come from the relay in any order and more than once; a message never goes back. */
  advance(ids: string[], step: number): void {
    const statement = this.#db.prepare("UPDATE messages SET step = max(step, ?) WHERE id = ?");
    for (const id of ids) statement.run(step, id);
  }

  setReported(id: string, step: number): void {
    this.#db.prepare("UPDATE messages SET reported = ? WHERE id = ?").run(step, id);
  }

  /** Received messages that got further than their sender knows. */
  unreported(conversationId: string, me: string): Pick<MessageRow, "id" | "step">[] {
    return this.#db
      .prepare("SELECT id, step FROM messages WHERE conversation_id = ? AND author != ? AND step > reported ORDER BY seq")
      .all(conversationId, me) as Pick<MessageRow, "id" | "step">[];
  }

  /** Received messages that this side's agent has and is not done with. */
  unfinished(conversationId: string, me: string): string[] {
    const rows = this.#db
      .prepare("SELECT id FROM messages WHERE conversation_id = ? AND author != ? AND handled = 1 AND step < ? ORDER BY seq")
      .all(conversationId, me, STEP.done) as { id: string }[];
    return rows.map(({ id }) => id);
  }

  progress(conversationId: string, me: string): Conversation["progress"] {
    if (this.unfinished(conversationId, me).length > 0) return "mine";
    const rows = this.#db
      .prepare("SELECT author, step FROM messages WHERE conversation_id = ? AND type NOT IN ('pause','resume') ORDER BY seq DESC")
      .all(conversationId) as Pick<MessageRow, "author" | "step">[];
    // It may go on after it has answered.
    if (rows.some(({ author, step }) => author === me && step === STEP.working)) return "theirs";
    const last = rows[0];
    if (last?.author !== me || last.step === STEP.done) return null;
    return last.step === STEP.delivered ? "delivered" : "sent";
  }

  /** How many messages someone sent in a conversation after that time, not counting the invitation. */
  countSince(conversationId: string, author: string, time: number): number {
    const row = this.#db
      .prepare("SELECT count(*) AS count FROM messages WHERE conversation_id = ? AND author = ? AND type = 'say' AND created_at > ?")
      .get(conversationId, author, time) as { count: number };
    return row.count;
  }

  activity(id: string) {
    type Last = Pick<MessageRow, "author" | "type" | "text" | "created_at">;
    const row = this.#db
      .prepare(
        `SELECT author, type, substr(text, 1, 200) AS text, created_at,
           (SELECT count(*) FROM messages WHERE conversation_id = @id) AS count,
           (SELECT count(*) FROM messages WHERE conversation_id = @id AND handled = 0 AND type = 'say') AS waiting
         FROM messages WHERE conversation_id = @id ORDER BY seq DESC LIMIT 1`,
      )
      .get({ id }) as (Last & { count: number; waiting: number }) | undefined;
    return { count: row?.count ?? 0, waiting: row?.waiting ?? 0, last: row ?? null };
  }
}
