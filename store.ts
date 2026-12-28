import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Incoming, MessageType, RemoteFile } from "./buzz.js";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type ConversationRow = {
  id: string;
  peer: string;
  topic: string;
  direction: "out" | "in";
  status: "invited" | "open" | "paused" | "closed";
  rules: string;
  notes: string;
  project_id: string | null;
  parent_thread_id: string | null;
  thread_id: string | null;
  /** Messages this bb's agent sent since its owner last let it go on. */
  sent: number;
  created_at: number;
  /** The agent has something to answer; what it ends its turn with goes to the other side. */
  busy: 0 | 1;
  /** What the agent asked its owner, as JSON; the conversation waits for the answer. */
  question: string | null;
};
export type StoredFile = RemoteFile & { path?: string };
export type MessageRow = {
  id: string;
  conversation_id: string;
  author: string;
  type: MessageType;
  text: string;
  files: StoredFile[];
  created_at: number;
  handled: 0 | 1;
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
];

export class Store {
  #db: Database;

  constructor(storage: BbPluginApi["storage"]) {
    this.#db = storage.database();
    storage.migrate(this.#db, MIGRATIONS);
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

  conversationOfThread(threadId: string): ConversationRow | undefined {
    return this.#db.prepare("SELECT * FROM conversations WHERE thread_id = ?").get(threadId) as
      | ConversationRow
      | undefined;
  }

  addConversation(row: ConversationRow): void {
    this.#db
      .prepare(
        `INSERT INTO conversations VALUES (@id, @peer, @topic, @direction, @status, @rules, @notes,
          @project_id, @parent_thread_id, @thread_id, @sent, @created_at, @busy, @question)`,
      )
      .run(row);
  }

  update(id: string, change: Partial<Omit<ConversationRow, "id">>): void {
    const columns = Object.keys(change).map((key) => `${key} = @${key}`);
    this.#db
      .prepare(`UPDATE conversations SET ${columns.join(", ")} WHERE id = @id`)
      .run({ ...change, id });
  }

  /** False when the message is already here: the relay repeats history on every connect. */
  addMessage(conversationId: string, message: Incoming, handled: boolean): boolean {
    const result = this.#db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, conversation_id, author, type, text, files, created_at, handled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id, conversationId, message.author, message.type, message.text,
        JSON.stringify(message.files), message.createdAt, handled ? 1 : 0,
      );
    return result.changes > 0;
  }

  messages(conversationId: string): MessageRow[] {
    const rows = this.#db
      .prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq")
      .all(conversationId) as (Omit<MessageRow, "files"> & { files: string })[];
    return rows.map((row) => ({ ...row, files: JSON.parse(row.files) }));
  }

  message(id: string): MessageRow | undefined {
    const row = this.#db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as
      | (Omit<MessageRow, "files"> & { files: string })
      | undefined;
    return row && { ...row, files: JSON.parse(row.files) };
  }

  setFiles(messageId: string, files: StoredFile[]): void {
    this.#db.prepare("UPDATE messages SET files = ? WHERE id = ?").run(JSON.stringify(files), messageId);
  }

  markHandled(ids: string[]): void {
    const statement = this.#db.prepare("UPDATE messages SET handled = 1 WHERE id = ?");
    for (const id of ids) statement.run(id);
  }

  activity(id: string): { count: number; updatedAt: number | null; lastAuthor: string | null } {
    return this.#db
      .prepare(
        `SELECT count(*) AS count, max(created_at) AS updatedAt,
          (SELECT author FROM messages WHERE conversation_id = @id ORDER BY seq DESC LIMIT 1) AS lastAuthor
         FROM messages WHERE conversation_id = @id`,
      )
      .get({ id }) as { count: number; updatedAt: number | null; lastAuthor: string | null };
  }
}
