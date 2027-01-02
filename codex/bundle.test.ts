import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { bundled, OUTPUT } from "./build.js";

it("has a bundle that matches the source", async () => {
  expect(readFileSync(OUTPUT, "utf8") === (await bundled()), "Run `npm run build:codex`").toBe(true);
}, 20_000);

it("gives the agent only what talks to people, and nothing in bb's own Codex", async () => {
  const start = async (env: object) => {
    const home = mkdtempSync(join(tmpdir(), "buzz-codex-"));
    const child = spawn(process.execPath, [OUTPUT], { env: { PATH: process.env.PATH, CODEX_HOME: home, ...env }, stdio: ["pipe", "pipe", "inherit"] });
    const ask = (id: number, method: string, params = {}) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    ask(2, "tools/list");
    for await (const line of createInterface({ input: child.stdout })) {
      const { id, result } = JSON.parse(line);
      if (id !== 2) continue;
      child.stdin.end();
      const tools = (result?.tools ?? []).filter(({ _meta }: any) => !_meta?.ui?.visibility).map(({ name }: any) => name);
      return { tools, files: existsSync(join(home, "ideal-buzz")) };
    }
    throw new Error("It ended without an answer");
  };
  const all = { tools: ["buzz_status", "buzz_start", "buzz_send"], files: true };
  expect(await start({})).toEqual(all);
  expect(await start({ BB_THREAD_ID: "thr_1" })).toEqual({ tools: [], files: false });
  // The app, opened from bb.
  expect(await start({ BB_THREAD_ID: "thr_1", CODEX_MCP_NODE_PATH: process.execPath })).toEqual(all);
}, 20_000);
