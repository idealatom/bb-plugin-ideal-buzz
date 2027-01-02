// Codex threads from outside. The app's own Codex takes no requests, but every Codex shares its threads and queue.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { HEADING } from "../prompts.js";

/** The thread was archived or deleted, so nobody will read what is sent to it. */
export class ThreadGone extends Error {}

export type Project = { name: string; folder: string };

/** The page's tool. It is also the last part of the page's address in the app. */
export const PAGE = "buzz_page";
/** Opens the page in the app. `address` is a path within the page. */
export const pageLink = (address: string) => `codex://plugins/ideal-buzz@ideal-buzz/app/${PAGE}?path=${encodeURIComponent(address)}`;

export interface Codex {
  /** A message in the queue starts a turn as soon as the thread is open and idle, whichever window or process has it. */
  queue(threadId: string, text: string): void;
  /** Creates an empty thread that works in this folder, with the permissions Codex gives threads there. */
  create(folder: string, name: string): Promise<string>;
  /** When something last happened in the thread, to the second. */
  lastActive(threadId: string): Promise<number>;
  /** When the user last wrote to the agent; 0 for never. */
  lastAsked(threadId: string): Promise<number>;
  /** Opens the thread in the app, which stays in the background. */
  open(threadId: string): void;
  /** Opens the Buzz page in the app, which stays in the background. See `pageLink`. */
  showPage(address: string): void;
  /** The projects in the app, in its order. */
  projects(): Promise<Project[]>;
  /** Shows a system notification. A click on it opens the Buzz page. */
  notify(title: string, text: string): void;
}

/** The Codex that started this process. The desktop app has its own copy, which is not in PATH. */
export function parentCodex(): string {
  return execFileSync("ps", ["-o", "comm=", "-p", String(process.ppid)], { encoding: "utf8" }).trim();
}

// An update of the plugin removes the folder this process started in, and Codex does not run in a missing one.
const options = { cwd: "/", timeout: 30_000 };

export function codexAt(path: string): Omit<Codex, "notify"> {
  type Call = (method: string, params: object) => Promise<any>;
  /** Starts a Codex just for these requests. When this returns, it has let go of the thread. */
  async function ask<T>(requests: (call: Call) => Promise<T>): Promise<T> {
    const child = spawn(path, ["app-server"], { ...options, stdio: ["pipe", "pipe", "ignore"] });
    const answers = new Map<number, (answer: { result?: unknown; error?: { message: string } }) => void>();
    const ended = new Promise<never>((_, reject) => {
      child.on("error", reject);
      child.on("exit", () => reject(new Error("Codex ended without an answer")));
    });
    ended.catch(() => {});
    createInterface({ input: child.stdout }).on("line", (line) => {
      const answer = JSON.parse(line);
      answers.get(answer.id)?.(answer);
    });
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const call: Call = async (method, params) => {
      const id = answers.size + 1;
      const answer = new Promise<{ result?: unknown; error?: { message: string } }>((resolve) => answers.set(id, resolve));
      send({ id, method, params });
      const { result, error } = await Promise.race([answer, ended]);
      if (error) throw new Error(`Codex refused ${method}: ${error.message}`);
      return result;
    };
    try {
      await call("initialize", { clientInfo: { name: "ideal_buzz", title: "Ideal Buzz", version: "1" }, capabilities: { experimentalApi: true } });
      send({ method: "initialized" });
      return await requests(call);
    } finally {
      child.stdin.end();
      await ended.catch(() => {});
    }
  }

  function openInApp(link: string): void {
    const { status, stderr, error } = spawnSync("open", ["-g", link], { ...options, encoding: "utf8" });
    if (status !== 0) throw new Error(`The Codex app did not open ${link}: ${error?.message ?? stderr.trim()}`);
  }

  return {
    queue(threadId, text) {
      const { status, stderr, error } = spawnSync(path, ["queue", "--thread", threadId, "--message", text], { ...options, encoding: "utf8" });
      if (status === 0) return;
      const reason = error?.message ?? stderr.trim();
      throw /is archived|no rollout found/.test(reason) ? new ThreadGone(reason) : new Error(`Codex did not take the message: ${reason}`);
    },
    create: (folder, name) => ask(async (call) => {
      const { thread } = await call("thread/start", { cwd: folder });
      await call("thread/name/set", { threadId: thread.id, name });
      return thread.id as string;
    }),
    lastActive: (threadId) => ask(async (call) => (await call("thread/read", { threadId })).thread.updatedAt * 1000),
    lastAsked: (threadId) => ask(async (call) => {
      let cursor: string | null = null;
      do {
        // The newest turn comes first.
        const { data, nextCursor } = await call("thread/turns/list", { threadId, cursor, itemsView: "full", deferImages: true });
        for (const { items } of data) {
          // What this plugin puts into the queue looks like the user's own messages.
          // Codex may not know the time of one.
          const asked = items.findLast(({ type, content, startedAtMs }: any) => type === "userMessage" && startedAtMs && !content[0]?.text?.startsWith(HEADING));
          if (asked) return asked.startedAtMs;
        }
        cursor = nextCursor;
      } while (cursor);
      return 0;
    }),
    open: (threadId) => openInApp(`codex://threads/${threadId}`),
    showPage: (address) => openInApp(pageLink(address)),
    projects: () => ask(async (call) => {
      const projects: Project[] = [];
      let cursor: string | null = null;
      do {
        const { data, nextCursor } = await call("project/list", { cursor });
        for (const { name, roots } of data) if (roots[0]) projects.push({ name, folder: roots[0].path });
        cursor = nextCursor;
      } while (cursor);
      return projects;
    }),
  };
}
