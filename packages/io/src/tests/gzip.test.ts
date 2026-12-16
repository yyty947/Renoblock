import test from "node:test";
import assert from "node:assert/strict";
import { DecompressionLimitError, gunzipConcatSafe, gzipCompress } from "../gzip.js";

test("gunzipConcatSafe round-trips single and concatenated multi-member GZip streams", () => {
  const a = new TextEncoder().encode("Renoblock member 1 ".repeat(200));
  const b = new TextEncoder().encode("Concatenated member 2 ".repeat(300));
  const c = new TextEncoder().encode("Final member 3!");
  const gzA = gzipCompress(a);
  const gzB = gzipCompress(b);
  const gzC = gzipCompress(c);

  assert.deepEqual(gunzipConcatSafe(gzA), a);

  const concat = new Uint8Array(gzA.length + gzB.length + gzC.length);
  concat.set(gzA, 0);
  concat.set(gzB, gzA.length);
  concat.set(gzC, gzA.length + gzB.length);

  const expected = new Uint8Array(a.length + b.length + c.length);
  expected.set(a, 0);
  expected.set(b, a.length);
  expected.set(c, a.length + b.length);
  assert.deepEqual(gunzipConcatSafe(concat), expected);
});

test("gunzipConcatSafe trips circuit breaker on zip-bomb payload exceeding maxBytes", () => {
  const bomb = new Uint8Array(512 * 1024); // 512 KB of zeros compresses to ~600 bytes
  const gz = gzipCompress(bomb);
  assert.ok(gz.length < 4096);
  assert.throws(() => gunzipConcatSafe(gz, 64 * 1024), DecompressionLimitError);
});
