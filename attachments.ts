import { readFile } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { crc32 } from "node:zlib";
import type { BuzzClient } from "./buzz.js";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
// Rendering and animation chunks allowed by Buzz's validate_png_metadata_free.
const rendering = new Set(["cHRM", "gAMA", "sBIT", "sRGB", "bKGD", "hIST", "tRNS", "sPLT", "acTL", "fcTL", "fdAT"]);

/** Keep compressed image data verbatim. Only the uploaded copy loses metadata. */
function withoutMetadata(data: Buffer<ArrayBuffer>, name: string): Buffer<ArrayBuffer> {
  if (!data.subarray(0, PNG.length).equals(PNG)) return data;
  const invalid = new Error(`Invalid PNG: ${name}`);
  const kept = [PNG];
  let hasPixels = false;
  for (let at = PNG.length; at + 12 <= data.length;) {
    const end = at + 12 + data.readUInt32BE(at);
    if (end > data.length || crc32(data.subarray(at + 4, end - 4)) !== data.readUInt32BE(end - 4)) throw invalid;
    const type = data.toString("latin1", at + 4, at + 8);
    if (at === PNG.length && type !== "IHDR") throw invalid;
    if (type === "IDAT") hasPixels = true;
    // An uppercase initial identifies a critical chunk.
    if (/^[A-Z]/.test(type) || rendering.has(type)) kept.push(data.subarray(at, end));
    if (type === "IEND") {
      if (!hasPixels || end !== data.length || end !== at + 12) throw invalid;
      return Buffer.concat(kept);
    }
    at = end;
  }
  throw invalid;
}

/** bb keeps the exact bytes the other side receives, with the same size and hash. */
export async function uploadFile(client: BuzzClient, path: string) {
  if (!isAbsolute(path)) throw new Error(`Give an absolute path, not ${path}`);
  const name = basename(path);
  const data = withoutMetadata(await readFile(path), name);
  return { file: await client.upload(name, data), data };
}
