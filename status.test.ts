import { expect, it } from "vitest";
import { QUIET, statusOf } from "./status.js";

const host = "buzz.example.com";
const chat = { host, status: "open", peer: { name: "Peter", pubkey: "peter" }, progress: null } as const;
const online = { host, connection: "online" as const, recentPeers: ["peter"] };

it("shows recent activity only for this peer on the connected relay", () => {
  expect(statusOf(chat, online)).toEqual({ text: "Client active recently", color: "var(--success)" });
  for (const recentPeers of [[], ["other"]])
    expect(statusOf(chat, { ...online, recentPeers })).toEqual({ text: "Presence unknown", color: QUIET });
  expect(statusOf(chat, { ...online, host: "other.example.com" })).toEqual({ text: `Waits on ${host}`, color: QUIET });
  for (const connection of ["offline", "connecting"] as const)
    expect(statusOf(chat, { ...online, connection })).toEqual({ text: "Relay disconnected", color: QUIET });
});

it("keeps conversation and delivery status ahead of recent activity", () => {
  expect(statusOf({ ...chat, status: "closed" }, online)).toEqual({ text: "Disconnected", color: QUIET });
  for (const status of ["invited", "paused"] as const)
    expect(statusOf({ ...chat, status }, online).needsMe).toBe(true);
  for (const [progress, text] of [
    ["sent", "Sent to Peter"],
    ["delivered", "Delivered to Peter"],
    ["mine", "My agent is working"],
    ["theirs", "Peter's agent is working"],
  ] as const) expect(statusOf({ ...chat, progress }, online).text).toBe(text);
});
