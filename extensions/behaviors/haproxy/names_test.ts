import { assertEquals, assertNotEquals } from "jsr:@std/assert@1.0.19";
import { nameKey, serverKey } from "./_lib/names.ts";

Deno.test("nameKey keeps ordinary HAProxy names unchanged", () => {
  for (const n of ["web", "be_web", "app-1", "api.v2", "A9"]) {
    assertEquals(nameKey(n), n);
  }
});

Deno.test("nameKey escapes colons, trailing dots and the empty name", () => {
  assertEquals(nameKey("a:b"), "a~3ab");
  assertEquals(nameKey("web."), "web~2e");
  assertEquals(nameKey("a.b"), "a.b");
  assertEquals(nameKey(""), "~");
  assertEquals(nameKey("é"), "~c3~a9");
});

Deno.test("nameKey is one-to-one where slug was not", () => {
  assertNotEquals(nameKey("a:b"), nameKey("a-b"));
  assertNotEquals(nameKey("-a"), nameKey("a"));
  assertNotEquals(nameKey("a."), nameKey("a"));
});

Deno.test("serverKey cannot confuse where the backend ends", () => {
  assertEquals(serverKey("app", "s1"), "s1@app");
  assertNotEquals(serverKey("a-b", "c"), serverKey("a", "b-c"));
  assertNotEquals(serverKey("a:b", "c"), serverKey("a-b", "c"));
  assertNotEquals(serverKey("a.b", "c"), serverKey("a", "b.c"));
});

Deno.test("serverKey round-trips over a sample of awkward pairs", () => {
  const names = ["a", "a-b", "b-c", "a:b", "b", "c", "a.", ".a", "-", "x@y"];
  const seen = new Map<string, string>();
  for (const b of names) {
    for (const s of names) {
      const key = serverKey(b, s);
      const pair = `${b}/${s}`;
      assertEquals(seen.get(key) ?? pair, pair, `collision on ${key}`);
      seen.set(key, pair);
    }
  }
});
