import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { uploadFile } from "./attachments.js";
import { BuzzClient } from "./buzz.js";
import { chunk, header, pixels } from "./png.fixture.js";

function fixture(input: Buffer, name: string) {
  const dir = mkdtempSync(join(tmpdir(), "buzz-upload-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const path = join(dir, name);
  writeFileSync(path, input);
  const client = new BuzzClient("buzz.test", "1".repeat(64));
  const upload = vi.spyOn(client, "upload").mockImplementation(async (name, data) => ({
    name, size: data.length, sha256: "0", mime: "image/png", url: "https://buzz.test/file",
  }));
  return { path, upload, send: () => uploadFile(client, path) };
}

it("strips metadata before a single upload and keeps the same sanitized copy without modifying the source", async () => {
  const metadata = ["tEXt", "iTXt", "zTXt", "eXIf", "iCCP", "pHYs", "tIME", "vpAg"];
  const input = Buffer.concat([...header, ...metadata.map((type) => chunk(type, Buffer.from("private"))), ...pixels]);
  const expected = Buffer.concat([...header, ...pixels]);
  const { send, upload, path } = fixture(input, "screenshot.png");
  const { file, data } = await send();
  expect(upload).toHaveBeenCalledExactlyOnceWith("screenshot.png", expected);
  expect(data).toEqual(expected);
  expect(file.size).toBe(expected.length);
  expect(readFileSync(path)).toEqual(input);
});

it("passes other formats through byte for byte regardless of extension", async () => {
  const data = Buffer.from("A text file containing PNG and tEXt");
  const { send, upload } = fixture(data, "misnamed.png");
  await send();
  expect(upload).toHaveBeenCalledExactlyOnceWith("misnamed.png", data);
});

it("rejects broken PNGs without uploading the original", async () => {
  const clean = Buffer.concat([...header, ...pixels]);
  const damaged = Buffer.from(clean);
  damaged[damaged.length - 13] ^= 1;
  for (const bad of [damaged, clean.subarray(0, -1), Buffer.concat([clean, Buffer.from("extra")])]) {
    const { send, upload } = fixture(bad, "bad.png");
    await expect(send()).rejects.toThrow("Invalid PNG");
    expect(upload).not.toHaveBeenCalled();
  }
});
