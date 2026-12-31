// A template package as a `.tar.gz`, for the tests of `hpy hv template`.
import { gzipSync } from "node:zlib";
import { Header, TarBuilder } from "../../src/core/tar.ts";

export function packageOf(files: Record<string, string>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const builder = new TarBuilder((c) => chunks.push(c));
  for (const [path, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const header = Header.ustar();
    header.setSize(body.length);
    header.setMode(0o644);
    header.setCksum();
    builder.appendData(header, path, body);
  }
  builder.finish();
  return gzipSync(Buffer.concat(chunks));
}
