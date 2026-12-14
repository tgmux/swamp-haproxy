import {
  assertEquals,
  assertNotEquals,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { nameKey, patternKey, serverKey } from "./_lib/names.ts";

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

Deno.test("nameKey separates names that used to collide", () => {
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

Deno.test("patternKey keeps simple paths readable", () => {
  assertEquals(
    patternKey("/etc/haproxy/maps/hosts.map"),
    "etc-haproxy-maps-hosts.map",
  );
  assertEquals(patternKey("/etc/allow-list.acl"), "etc-allow~2dlist.acl");
  assertEquals(patternKey("/a b:c~"), "a~20b~3ac~7e");
  assertEquals(patternKey("/maps/x."), "maps-x~2e");
  assertEquals(patternKey("/"), "~2f");
  assertEquals(patternKey("#12"), "@12");
});

Deno.test("patternKey rejects refs that are neither paths nor ids", () => {
  assertThrows(() => patternKey("hosts.map"));
  assertThrows(() => patternKey("#x"));
});

Deno.test("patternKey separates refs that used to collide", () => {
  const refs = [
    "/a/b.map",
    "/a-b.map",
    "/a_b.map",
    "/a b.map",
    "/a//b.map",
    "/a/b.map.",
    "/12",
    "#12",
    "/@12",
    "/",
    "//",
    "/~2f",
    "/a/~2db.map",
    "/a/-b.map",
  ];
  const keys = refs.map(patternKey);
  assertEquals(new Set(keys).size, refs.length, keys.join(" "));
});
