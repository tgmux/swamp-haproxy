import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./dataplane.ts";
import { jsonEqual, mergeObject } from "./_lib/dataplane_client.ts";

type Obj = Record<string, unknown>;

/** In-memory state of the fake Data Plane API. */
interface FakeState {
  version: number;
  backends: Map<string, { obj: Obj; servers: Map<string, Obj> }>;
  frontends: Map<string, { obj: Obj; binds: Map<string, Obj> }>;
  reloadStatus: "succeeded" | "failed";
  /** Return a 422 for POST/PUT on paths containing this text. */
  rejectPath?: string;
  log: string[];
}

function newState(): FakeState {
  return {
    version: 1,
    backends: new Map([[
      "app",
      {
        obj: { name: "app", balance: { algorithm: "roundrobin" } },
        servers: new Map([["s1", {
          name: "s1",
          address: "192.0.2.1",
          port: 80,
        }]]),
      },
    ]]),
    frontends: new Map(),
    reloadStatus: "succeeded",
    log: [],
  };
}

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const notFound = () => json({ code: 404, message: "missing object" }, 404);

/**
 * A fake Data Plane API v3 covering the endpoints the behavior uses.
 * Transactional writes are applied immediately; tests assert on the
 * request log for commit/discard behavior.
 */
async function withFakeApi(
  state: FakeState,
  fn: (url: string) => Promise<void>,
): Promise<void> {
  const ac = new AbortController();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, signal: ac.signal, onListen() {} },
    async (req) => {
      const u = new URL(req.url);
      const p = u.pathname;
      const m = req.method;
      state.log.push(`${m} ${p}`);
      if (req.headers.get("authorization") !== "Basic " + btoa("admin:pw")) {
        return json({ code: 401, message: "unauthorized" }, 401);
      }
      const body = m === "POST" || m === "PUT"
        ? await req.json().catch(() => null) as Obj | null
        : null;
      if (state.rejectPath && body && p.includes(state.rejectPath)) {
        return json({ code: 422, message: "invalid field" }, 422);
      }
      const C = "/v3/services/haproxy/configuration";
      let mm: RegExpMatchArray | null;
      if (p === `${C}/version`) return json(state.version);
      if (p === "/v3/services/haproxy/transactions" && m === "POST") {
        return json({ id: "tx1", _version: state.version, status: "in_progress" });
      }
      if ((mm = p.match(/^\/v3\/services\/haproxy\/transactions\/(.+)$/))) {
        if (m === "DELETE") return new Response(null, { status: 204 });
        state.version++;
        return json({ id: mm[1], status: "success" }, 202, {
          "Reload-ID": "2026-01-01-1",
        });
      }
      if (p.startsWith("/v3/services/haproxy/reloads/")) {
        return json({ id: "2026-01-01-1", status: state.reloadStatus });
      }
      const full = u.searchParams.get("full_section") === "true";
      const fullBackend = (b: { obj: Obj; servers: Map<string, Obj> }) =>
        full ? { ...b.obj, servers: Object.fromEntries(b.servers) } : b.obj;
      if (p === `${C}/backends`) {
        if (m === "GET") return json([...state.backends.values()].map(fullBackend));
        state.backends.set(String(body!.name), {
          obj: body!,
          servers: new Map(),
        });
        return json(body, 201);
      }
      if ((mm = p.match(/^\/v3\/services\/haproxy\/configuration\/backends\/([^/]+)$/))) {
        const b = state.backends.get(decodeURIComponent(mm[1]));
        if (!b) return notFound();
        if (m === "GET") return json(fullBackend(b));
        if (m === "PUT") {
          b.obj = body!;
          return json(body);
        }
        state.backends.delete(decodeURIComponent(mm[1]));
        return new Response(null, { status: 204 });
      }
      if ((mm = p.match(/backends\/([^/]+)\/servers(?:\/([^/]+))?$/))) {
        const b = state.backends.get(decodeURIComponent(mm[1]));
        if (!b) return notFound();
        const name = mm[2] && decodeURIComponent(mm[2]);
        if (!name) {
          if (m === "GET") return json([...b.servers.values()]);
          b.servers.set(String(body!.name), body!);
          return json(body, 201);
        }
        if (!b.servers.has(name)) return notFound();
        if (m === "GET") return json(b.servers.get(name));
        if (m === "PUT") {
          b.servers.set(name, body!);
          return json(body);
        }
        b.servers.delete(name);
        return new Response(null, { status: 202, headers: { "Reload-ID": "2026-01-01-1" } });
      }
      if (p === `${C}/frontends`) {
        if (m === "GET") {
          return json([...state.frontends.values()].map((f) =>
            full ? { ...f.obj, binds: Object.fromEntries(f.binds) } : f.obj
          ));
        }
        state.frontends.set(String(body!.name), { obj: body!, binds: new Map() });
        return json(body, 201);
      }
      if ((mm = p.match(/frontends\/([^/]+)\/binds(?:\/([^/]+))?$/))) {
        const f = state.frontends.get(decodeURIComponent(mm[1]));
        if (!f) return notFound();
        const name = mm[2] && decodeURIComponent(mm[2]);
        if (!name) {
          if (m === "GET") return json([...f.binds.values()]);
          f.binds.set(String(body!.name), body!);
          return json(body, 201);
        }
        if (m === "PUT") f.binds.set(name, body!);
        else f.binds.delete(name);
        return json(body);
      }
      if ((mm = p.match(/^\/v3\/services\/haproxy\/configuration\/frontends\/([^/]+)$/))) {
        const f = state.frontends.get(decodeURIComponent(mm[1]));
        if (!f) return notFound();
        if (m === "GET") {
          return json(full ? { ...f.obj, binds: Object.fromEntries(f.binds) } : f.obj);
        }
        if (m === "PUT") {
          f.obj = body!;
          return json(body);
        }
        state.frontends.delete(decodeURIComponent(mm[1]));
        return new Response(null, { status: 204 });
      }
      return notFound();
    },
  );
  try {
    await fn(`http://127.0.0.1:${server.addr.port}`);
  } finally {
    ac.abort();
    await server.finished;
  }
}

function ctxFor(url: string, extra: Record<string, unknown> = {}) {
  const t = createModelTestContext({
    globalArgs: {
      url,
      username: "admin",
      password: "pw",
      timeoutMs: 2000,
      reloadTimeoutMs: 2000,
    },
    ...extra,
  });
  const deleted: string[] = [];
  const context = Object.assign(t.context, {
    deleteResource: (name: string) => {
      deleted.push(name);
      return Promise.resolve();
    },
  });
  return { ...t, context, getDeletedResources: () => [...deleted] };
}

const commits = (s: FakeState) =>
  s.log.filter((l) => l === "PUT /v3/services/haproxy/transactions/tx1").length;
const discards = (s: FakeState) =>
  s.log.filter((l) => l === "DELETE /v3/services/haproxy/transactions/tx1").length;

Deno.test("mergeObject and jsonEqual", () => {
  assertEquals(mergeObject({ a: 1, b: 2 }, { b: null, c: 3, d: undefined }), {
    a: 1,
    c: 3,
  });
  assert(jsonEqual({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 }));
  assert(!jsonEqual({ a: 1 }, { a: "1" }));
});

Deno.test("upsertBackend creates a backend and servers in one commit", async () => {
  const state = newState();
  await withFakeApi(state, async (url) => {
    const { context, getWrittenResources } = ctxFor(url);
    await behavior.methods.upsertBackend.execute({
      name: "web",
      mode: "http",
      balance: "leastconn",
      servers: [
        { name: "a", address: "192.0.2.10", port: 8080, check: true },
        { name: "b", address: "192.0.2.11", port: 8080, weight: 50 },
      ],
      pruneServers: true,
    }, context);
    assertEquals(commits(state), 1);
    const web = state.backends.get("web")!;
    assertEquals(web.obj.balance, { algorithm: "leastconn" });
    assertEquals(web.servers.get("a")!.check, "enabled");
    const [backend, change] = getWrittenResources();
    assertEquals(backend.name, "backend-web");
    const stored = behavior.resources.backend.schema.strict().parse(
      backend.data,
    );
    assertEquals(stored.mode, "http");
    assertEquals(stored.balance, "leastconn");
    assertEquals(stored.servers.map((x) => [x.name, x.check, x.weight]), [
      ["a", true, null],
      ["b", null, 50],
    ]);
    assertEquals(stored.servers[0].config.check, "enabled");
    assertEquals(stored.config.balance, { algorithm: "leastconn" });
    assertEquals("servers" in stored.config, false);
    assertEquals(change.data.actions, [
      "create backend web",
      "create server a",
      "create server b",
    ]);
    assertEquals(change.data.reloadStatus, "succeeded");
  });
});

Deno.test("upsertBackend with nothing to change does not reload", async () => {
  const state = newState();
  await withFakeApi(state, async (url) => {
    const { context, getWrittenResources } = ctxFor(url);
    await behavior.methods.upsertBackend.execute({
      name: "app",
      balance: "roundrobin",
      servers: [{ name: "s1", address: "192.0.2.1", port: 80 }],
      pruneServers: true,
    }, context);
    assertEquals(commits(state), 0);
    assertEquals(discards(state), 1);
    const change = getWrittenResources().find((w) => w.specName === "change")!;
    assertEquals(change.data.changed, false);
    assertEquals(change.data.reloadStatus, "none");
  });
});

Deno.test("upsertBackend prunes unlisted servers only when asked", async () => {
  const state = newState();
  await withFakeApi(state, async (url) => {
    const { context } = ctxFor(url);
    await behavior.methods.upsertBackend.execute({
      name: "app",
      servers: [{ name: "s2", address: "192.0.2.2", port: 80 }],
      pruneServers: false,
    }, context);
    assertEquals([...state.backends.get("app")!.servers.keys()], ["s1", "s2"]);
    await behavior.methods.upsertBackend.execute({
      name: "app",
      servers: [{ name: "s2", address: "192.0.2.2", port: 80 }],
      pruneServers: true,
    }, context);
    assertEquals([...state.backends.get("app")!.servers.keys()], ["s2"]);
  });
});

Deno.test("an API validation error discards the transaction and writes nothing", async () => {
  const state = newState();
  state.rejectPath = "/servers";
  await withFakeApi(state, async (url) => {
    const { context, getWrittenResources } = ctxFor(url);
    await assertRejects(
      () =>
        behavior.methods.upsertBackend.execute({
          name: "app",
          servers: [{ name: "bad", address: "192.0.2.9" }],
          pruneServers: false,
        }, context),
      Error,
      "422",
    );
    assertEquals(commits(state), 0);
    assertEquals(discards(state), 1);
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("a failed reload fails the method and writes nothing", async () => {
  const state = newState();
  state.reloadStatus = "failed";
  await withFakeApi(state, async (url) => {
    const { context, getWrittenResources } = ctxFor(url);
    await assertRejects(
      () =>
        behavior.methods.upsertServer.execute({
          backend: "app",
          name: "s1",
          address: "192.0.2.1",
          port: 81,
        }, context),
      Error,
      "failed to reload",
    );
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("deletes are idempotent", async () => {
  const state = newState();
  await withFakeApi(state, async (url) => {
    const { context, getDeletedResources } = ctxFor(url);
    await behavior.methods.deleteBackend.execute({ name: "app" }, context);
    assertEquals(state.backends.has("app"), false);
    await behavior.methods.deleteBackend.execute({ name: "app" }, context);
    assertEquals(commits(state), 1);
    assertEquals(getDeletedResources(), ["backend-app", "backend-app"]);
    await behavior.methods.deleteServer.execute(
      { backend: "app", server: "s1" },
      context,
    );
  });
});

Deno.test("upsertFrontend reconciles binds", async () => {
  const state = newState();
  await withFakeApi(state, async (url) => {
    const { context, getWrittenResources } = ctxFor(url);
    await behavior.methods.upsertFrontend.execute({
      name: "fe",
      mode: "http",
      defaultBackend: "app",
      binds: [{ port: 80 }, { address: "127.0.0.1", port: 8443 }],
      pruneBinds: true,
    }, context);
    const fe = state.frontends.get("fe")!;
    assertEquals([...fe.binds.keys()], [":80", "127.0.0.1:8443"]);
    assertEquals(fe.obj.default_backend, "app");
    const stored = behavior.resources.frontend.schema.strict().parse(
      getWrittenResources()[0].data,
    );
    assertEquals(stored.defaultBackend, "app");
    assertEquals(stored.binds.map((b) => [b.name, b.address, b.port]), [
      [":80", null, 80],
      ["127.0.0.1:8443", "127.0.0.1", 8443],
    ]);
    assertEquals("binds" in stored.config, false);
    await behavior.methods.upsertFrontend.execute({
      name: "fe",
      binds: [{ port: 80 }],
      pruneBinds: true,
    }, context);
    assertEquals([...fe.binds.keys()], [":80"]);
  });
});

Deno.test("sync stores every section and removes vanished ones", async () => {
  const state = newState();
  await withFakeApi(state, async (url) => {
    const { context, getWrittenResources, getDeletedResources } = ctxFor(url, {
      storedResources: {
        configuration: { backends: ["app", "old"], frontends: ["gone"] },
      },
    });
    await behavior.methods.sync.execute({}, context);
    const written = getWrittenResources();
    assertEquals(written.map((w) => w.name), ["backend-app", "configuration"]);
    assertEquals(
      (written[0].data.servers as Obj[]).map((s) => s.name),
      ["s1"],
    );
    assertEquals(getDeletedResources(), ["backend-old", "frontend-gone"]);
  });
});

Deno.test("api-reachable check reports bad credentials", async () => {
  const state = newState();
  await withFakeApi(state, async (url) => {
    const result = await behavior.checks["api-reachable"].execute({
      globalArgs: {
        url,
        username: "admin",
        password: "wrong",
        timeoutMs: 2000,
        reloadTimeoutMs: 2000,
      },
    });
    assertEquals(result.pass, false);
    assert(result.errors?.[0].includes("401"));
  });
});
