import { crc32, deflateSync } from "node:zlib";

export function chunk(type: string, payload = Buffer.alloc(0)) {
  const part = Buffer.alloc(12 + payload.length);
  part.writeUInt32BE(payload.length);
  part.write(type, 4);
  payload.copy(part, 8);
  part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
  return part;
}

// One translucent palette pixel. Preserve the original palette, alpha and compressed bytes.
export const header = [
  Buffer.from("89504e470d0a1a0a", "hex"),
  chunk("IHDR", Buffer.from("00000001000000010803000000", "hex")),
];
export const pixels = [
  chunk("PLTE", Buffer.from([20, 60, 200])),
  chunk("tRNS", Buffer.from([128])),
  chunk("IDAT", deflateSync(Buffer.from([0, 0]))),
  chunk("IEND"),
];
