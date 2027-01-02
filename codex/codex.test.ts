// The answers of Codex come from a script here.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HEADING } from "../prompts.js";
import { codexAt } from "./codex.js";

it("knows when the user last wrote to the agent, also in the middle of a turn", async () => {
  const wrote = (text: string, startedAtMs?: number | null) => ({ type: "userMessage", content: [{ type: "text", text }], startedAtMs });
  const buzz = (startedAtMs: number) => wrote(`${HEADING}Anna · Audit`, startedAtMs);
  const lastAsked = (...pages: object[][][]) => {
    const path = join(mkdtempSync(join(tmpdir(), "buzz-codex-")), "codex");
    writeFileSync(path, `#!${process.execPath}
const pages = ${JSON.stringify(pages.map((turns) => turns.map((items) => ({ items }))))};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line), page = Number(params?.cursor ?? 0);
  if (id) console.log(JSON.stringify({ id, result: method === "initialize" ? {} : { data: pages[page], nextCursor: pages[page + 1] ? String(page + 1) : null } }));
});`);
    chmodSync(path, 0o700);
    return codexAt(path).lastAsked("t");
  };
  expect(await lastAsked([[buzz(50), wrote("Also this", 60), { type: "agentMessage" }], [wrote("Hi", 10)]])).toBe(60);
  expect(await lastAsked([[buzz(50)]], [[buzz(40)], [wrote("Hi", 10)]])).toBe(10);
  // One whose time Codex does not know does not count.
  expect(await lastAsked([[wrote("When?", null), wrote("When?")], [wrote("Hi", 10)]])).toBe(10);
  expect(await lastAsked([[buzz(50)]])).toBe(0);
});
