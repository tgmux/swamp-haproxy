/**
 * HAProxy Data Plane API behavior.
 *
 * Manages HAProxy's persistent configuration through the Data Plane API v3:
 * reads backends and frontends into swamp data, and creates, updates and
 * deletes backends, servers, frontends and binds. Every write method runs in
 * a single transaction, skips the commit (and the reload) when nothing
 * changed, and waits for HAProxy's reload to finish, failing if it fails.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  DataPlaneClient,
  DataPlaneError,
  jsonEqual,
  mergeObject,
  paths,
  type ReloadResult,
  withTx,
  withVersion,
} from "./_lib/dataplane_client.ts";
import { nameKey } from "./_lib/names.ts";

/** Connection settings shared by every method. */
const GlobalArgsSchema = z.object({
  url: z.string().url().describe(
    "Data Plane API base URL, e.g. http://haproxy-1:5555",
  ),
  username: z.string().min(1).describe("Data Plane API user"),
  password: z.string().min(1).meta({ sensitive: true }).describe(
    "Data Plane API password; supply it with ${{ vault.get(<vault>, <key>) }}",
  ),
  timeoutMs: z.number().int().positive().default(15_000).describe(
    "Per-request timeout in milliseconds",
  ),
  reloadTimeoutMs: z.number().int().positive().default(60_000).describe(
    "How long write methods wait for HAProxy to finish reloading",
  ),
});

/** Resolved global arguments. */
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const nameField = z.string().regex(/^[A-Za-z0-9_.:-]+$/);
const extraFields = z.record(z.string(), z.unknown()).optional().describe(
  "Further Data Plane API v3 fields for this object, merged over the rest. A null value removes a field.",
);

/** A server as these methods accept it. */
const ServerSpecSchema = z.object({
  name: nameField.describe("Server name"),
  address: z.string().min(1).describe("IP address or hostname"),
  port: z.number().int().min(1).max(65535).optional(),
  weight: z.number().int().min(0).max(256).optional(),
  maxconn: z.number().int().positive().optional(),
  check: z.boolean().optional().describe("Active health checks"),
  backup: z.boolean().optional(),
  ssl: z.boolean().optional().describe("TLS to the server"),
  verify: z.enum(["none", "required"]).optional().describe(
    "Verify the server's TLS certificate",
  ),
  options: extraFields,
});

/** Accepted server spec. */
type ServerSpec = z.infer<typeof ServerSpecSchema>;

/** A bind (listening address) as these methods accept it. */
const BindSpecSchema = z.object({
  name: z.string().min(1).optional().describe(
    "Bind name; defaults to <address>:<port>",
  ),
  address: z.string().optional().describe("Listen address; omit for all"),
  port: z.number().int().min(1).max(65535),
  ssl: z.boolean().optional(),
  sslCertificate: z.string().optional().describe(
    "Certificate path for TLS binds",
  ),
  options: extraFields,
});

/** Accepted bind spec. */
type BindSpec = z.infer<typeof BindSpecSchema>;

const rawConfig = z.record(z.string(), z.unknown()).describe(
  "The object exactly as the Data Plane API v3 returned it",
);

/** A stored server: the fields the methods set, plus the raw object. */
const ServerObjSchema = z.object({
  name: z.string(),
  address: z.string().nullable(),
  port: z.number().nullable(),
  weight: z.number().nullable(),
  maxconn: z.number().nullable(),
  check: z.boolean().nullable().describe("Active health checks enabled"),
  backup: z.boolean().nullable(),
  ssl: z.boolean().nullable(),
  verify: z.string().nullable(),
  maintenance: z.boolean().nullable().describe(
    "Configured to start in maintenance",
  ),
  config: rawConfig,
});

const BackendSchema = z.object({
  name: z.string(),
  mode: z.string().nullable(),
  balance: z.string().nullable().describe("Balance algorithm"),
  servers: z.array(ServerObjSchema),
  config: rawConfig.describe(
    "The backend exactly as the Data Plane API v3 returned it, without servers",
  ),
  syncedAt: z.iso.datetime(),
});

/** A stored bind: the fields the methods set, plus the raw object. */
const BindObjSchema = z.object({
  name: z.string(),
  address: z.string().nullable(),
  port: z.number().nullable(),
  ssl: z.boolean().nullable(),
  sslCertificate: z.string().nullable(),
  config: rawConfig,
});

const FrontendSchema = z.object({
  name: z.string(),
  mode: z.string().nullable(),
  defaultBackend: z.string().nullable(),
  binds: z.array(BindObjSchema),
  config: rawConfig.describe(
    "The frontend exactly as the Data Plane API v3 returned it, without binds",
  ),
  syncedAt: z.iso.datetime(),
});

const ConfigurationSchema = z.object({
  version: z.number(),
  backends: z.array(z.string()),
  frontends: z.array(z.string()),
  syncedAt: z.iso.datetime(),
});

const InfoSchema = z.object({
  apiVersion: z.string(),
  apiBuildDate: z.string().nullable(),
  haproxyVersion: z.string().nullable(),
  uptimeSec: z.number().nullable(),
  configVersion: z.number(),
  runtime: z.record(z.string(), z.unknown()),
  collectedAt: z.iso.datetime(),
});

const ChangeSchema = z.object({
  method: z.string(),
  target: z.string(),
  changed: z.boolean(),
  actions: z.array(z.string()),
  reloadId: z.string().nullable(),
  reloadStatus: z.enum(["succeeded", "failed", "in_progress", "none"]),
  at: z.iso.datetime(),
});

/** Method context fields this behavior uses. */
type Ctx = {
  globalArgs: GlobalArgs;
  methodName?: string;
  signal?: AbortSignal;
  logger: {
    info(msg: string, props?: Record<string, unknown>): void;
    warning(msg: string, props?: Record<string, unknown>): void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
  deleteResource?: (name: string) => Promise<void>;
  createFileWriter?: (
    specName: string,
    name: string,
  ) => { writeText(text: string): Promise<{ name: string }> };
};

type Obj = Record<string, unknown>;

/** Build a client for this run. */
function clientFor(ctx: Ctx): DataPlaneClient {
  const g = ctx.globalArgs;
  ctx.logger.info("{method}: using HAProxy Data Plane API at {url}", {
    method: ctx.methodName ?? "run",
    url: g.url,
  });
  return new DataPlaneClient({
    url: g.url,
    username: g.username,
    password: g.password,
    timeoutMs: g.timeoutMs,
    reloadTimeoutMs: g.reloadTimeoutMs,
    signal: ctx.signal,
  });
}

/** Data Plane API body for a server spec, merged over the existing one. */
function serverBody(spec: ServerSpec, existing: Obj | null): Obj {
  const onOff = (b: boolean | undefined) =>
    b === undefined ? undefined : b ? "enabled" : "disabled";
  return mergeObject(existing, {
    name: spec.name,
    address: spec.address,
    port: spec.port,
    weight: spec.weight,
    maxconn: spec.maxconn,
    check: onOff(spec.check),
    backup: onOff(spec.backup),
    ssl: onOff(spec.ssl),
    verify: spec.verify,
    ...(spec.options ?? {}),
  });
}

/** Data Plane API body for a bind spec, merged over the existing one. */
function bindBody(spec: BindSpec, existing: Obj | null): Obj {
  return mergeObject(existing, {
    name: bindName(spec),
    address: spec.address,
    port: spec.port,
    ssl: spec.ssl,
    ssl_certificate: spec.sslCertificate,
    ...(spec.options ?? {}),
  });
}

function bindName(spec: BindSpec): string {
  return spec.name ?? `${spec.address ?? ""}:${spec.port}`;
}

/** Convert a `{name: obj}` map (full_section) into an array. */
function children(v: unknown): Obj[] {
  if (Array.isArray(v)) return v as Obj[];
  if (v && typeof v === "object") {
    return Object.values(v as Record<string, Obj>);
  }
  return [];
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" ? v : null;
}

/** Data Plane `"enabled"`/`"disabled"` (or a boolean) as a boolean. */
function flag(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (v === "enabled") return true;
  if (v === "disabled") return false;
  return null;
}

function without(o: Obj, key: string): Obj {
  const { [key]: _drop, ...rest } = o;
  return rest;
}

function serverRecord(s: Obj): z.infer<typeof ServerObjSchema> {
  return {
    name: String(s.name),
    address: str(s.address),
    port: num(s.port),
    weight: num(s.weight),
    maxconn: num(s.maxconn),
    check: flag(s.check),
    backup: flag(s.backup),
    ssl: flag(s.ssl),
    verify: str(s.verify),
    maintenance: flag(s.maintenance),
    config: s,
  };
}

function bindRecord(b: Obj): z.infer<typeof BindObjSchema> {
  return {
    name: String(b.name),
    address: str(b.address),
    port: num(b.port),
    ssl: flag(b.ssl),
    sslCertificate: str(b.ssl_certificate),
    config: b,
  };
}

function backendRecord(
  b: Obj,
  now: string,
): z.infer<typeof BackendSchema> {
  const balance = b.balance as Obj | undefined;
  return {
    name: String(b.name),
    mode: str(b.mode),
    balance: str(balance?.algorithm),
    servers: children(b.servers).map(serverRecord),
    config: without(b, "servers"),
    syncedAt: now,
  };
}

function frontendRecord(
  f: Obj,
  now: string,
): z.infer<typeof FrontendSchema> {
  return {
    name: String(f.name),
    mode: str(f.mode),
    defaultBackend: str(f.default_backend),
    binds: children(f.binds).map(bindRecord),
    config: without(f, "binds"),
    syncedAt: now,
  };
}

/**
 * Reconcile a parent's child objects (servers of a backend, binds of a
 * frontend) inside a transaction. Returns the actions taken.
 */
async function reconcileChildren(
  client: DataPlaneClient,
  tx: string,
  kind: string,
  listPath: string,
  itemPath: (name: string) => string,
  desired: Obj[],
  prune: boolean,
): Promise<string[]> {
  const current = (await client.get<Obj[]>(withTx(listPath, tx))) ?? [];
  const byName = new Map(current.map((c) => [String(c.name), c]));
  const actions: string[] = [];
  for (const want of desired) {
    const name = String(want.name);
    const have = byName.get(name);
    if (!have) {
      await client.request("POST", withTx(listPath, tx), want);
      actions.push(`create ${kind} ${name}`);
    } else if (!jsonEqual(have, want)) {
      await client.request("PUT", withTx(itemPath(name), tx), want);
      actions.push(`update ${kind} ${name}`);
    }
  }
  if (prune) {
    const keep = new Set(desired.map((d) => String(d.name)));
    for (const name of byName.keys()) {
      if (keep.has(name)) continue;
      await client.request("DELETE", withTx(itemPath(name), tx));
      actions.push(`delete ${kind} ${name}`);
    }
  }
  return actions;
}

/** Fail on a failed reload, warn on one still running. */
function checkReload(ctx: Ctx, reload: ReloadResult, what: string): void {
  if (reload.status === "failed") {
    throw new Error(
      `${what} was committed to the configuration but HAProxy failed to reload (reload ${reload.id}): ${
        reload.response ?? "no output"
      }. Run sync to see the stored configuration.`,
    );
  }
  if (reload.status === "in_progress") {
    ctx.logger.warning(
      "Reload {id} still running after {ms}ms; check it with the Data Plane API",
      { id: reload.id, ms: ctx.globalArgs.reloadTimeoutMs },
    );
  }
}

/** Store the outcome of a write method. */
function writeChange(
  ctx: Ctx,
  method: string,
  target: string,
  actions: string[],
  reload: ReloadResult,
): Promise<{ name: string }> {
  ctx.logger.info("{target}: {summary} (reload: {reload})", {
    target,
    summary: actions.length > 0 ? actions.join(", ") : "already up to date",
    reload: reload.status,
  });
  return ctx.writeResource("change", "last-change", {
    method,
    target,
    changed: actions.length > 0,
    actions,
    reloadId: reload.id,
    reloadStatus: reload.status,
    at: new Date().toISOString(),
  });
}

/** Re-read one backend (with servers) and store it. */
async function storeBackend(
  ctx: Ctx,
  client: DataPlaneClient,
  name: string,
): Promise<{ name: string }> {
  const b = await client.get<Obj>(`${paths.backend(name)}?full_section=true`);
  return ctx.writeResource(
    "backend",
    `backend-${nameKey(name)}`,
    backendRecord(b, new Date().toISOString()),
  );
}

/** Re-read one frontend (with binds) and store it. */
async function storeFrontend(
  ctx: Ctx,
  client: DataPlaneClient,
  name: string,
): Promise<{ name: string }> {
  const f = await client.get<Obj>(`${paths.frontend(name)}?full_section=true`);
  return ctx.writeResource(
    "frontend",
    `frontend-${nameKey(name)}`,
    frontendRecord(f, new Date().toISOString()),
  );
}

/** HAProxy Data Plane API behavior: persistent configuration management. */
export const behavior = {
  type: "@dodgy-cloud/haproxy/dataplane",
  version: "2026.12.14.4",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.2",
      description:
        "Backend and frontend names with : are encoded one-to-one; global arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.4",
      description:
        "Backend and frontend data use declared fields plus a raw config object; global arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    info: {
      description: "Data Plane API and HAProxy process information",
      schema: InfoSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    configuration: {
      description: "Configuration version and the names of all sections",
      schema: ConfigurationSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    backend: {
      description: "A backend with its servers (instance backend-<name>)",
      schema: BackendSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    frontend: {
      description: "A frontend with its binds (instance frontend-<name>)",
      schema: FrontendSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    change: {
      description: "What the last write method changed and how the reload went",
      schema: ChangeSchema,
      lifetime: "infinite",
      garbageCollection: 100,
    },
  },
  files: {
    rawConfig: {
      description: "The haproxy.cfg the Data Plane API manages",
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  checks: {
    "api-reachable": {
      description: "The Data Plane API answers and accepts the credentials",
      labels: ["live"],
      execute: async (context: { globalArgs: GlobalArgs }) => {
        const g = context.globalArgs;
        const client = new DataPlaneClient({
          url: g.url,
          username: g.username,
          password: g.password,
          timeoutMs: g.timeoutMs,
          reloadTimeoutMs: g.reloadTimeoutMs,
        });
        try {
          await client.configVersion();
          return { pass: true };
        } catch (err) {
          return {
            pass: false,
            errors: [
              `Cannot use the Data Plane API at ${g.url}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            ],
          };
        }
      },
    },
  },
  methods: {
    info: {
      description: "Read Data Plane API and HAProxy process information",
      kind: "read",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const api = await client.get<{
          api?: { version?: string; build_date?: string };
        }>("/v3/info");
        const rt = await client.getOrNull<{ info?: Obj }>(
          "/v3/services/haproxy/runtime/info",
        );
        const info = rt?.info ?? {};
        const handle = await ctx.writeResource("info", "info", {
          apiVersion: api.api?.version ?? "unknown",
          apiBuildDate: api.api?.build_date ?? null,
          haproxyVersion: typeof info.version === "string"
            ? info.version
            : null,
          uptimeSec: typeof info.uptime === "number" ? info.uptime : null,
          configVersion: await client.configVersion(),
          runtime: info,
          collectedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    sync: {
      description:
        "Read every backend and frontend into backend-<name> and frontend-<name> resources, removing ones that no longer exist",
      kind: "read",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const version = await client.configVersion();
        const backends = await client.get<Obj[]>(
          `${paths.backends()}?full_section=true`,
        );
        const frontends = await client.get<Obj[]>(
          `${paths.frontends()}?full_section=true`,
        );
        const now = new Date().toISOString();
        const handles: { name: string }[] = [];
        for (const b of backends) {
          handles.push(
            await ctx.writeResource(
              "backend",
              `backend-${nameKey(String(b.name))}`,
              backendRecord(b, now),
            ),
          );
        }
        for (const f of frontends) {
          handles.push(
            await ctx.writeResource(
              "frontend",
              `frontend-${nameKey(String(f.name))}`,
              frontendRecord(f, now),
            ),
          );
        }
        const backendNames = backends.map((b) => String(b.name));
        const frontendNames = frontends.map((f) => String(f.name));
        const previous = await ctx.readResource?.("configuration") as
          | { backends?: string[]; frontends?: string[] }
          | null
          | undefined;
        for (const old of previous?.backends ?? []) {
          if (!backendNames.includes(old)) {
            await ctx.deleteResource?.(`backend-${nameKey(old)}`);
          }
        }
        for (const old of previous?.frontends ?? []) {
          if (!frontendNames.includes(old)) {
            await ctx.deleteResource?.(`frontend-${nameKey(old)}`);
          }
        }
        handles.push(
          await ctx.writeResource("configuration", "configuration", {
            version,
            backends: backendNames,
            frontends: frontendNames,
            syncedAt: now,
          }),
        );
        ctx.logger.info(
          "Synced {b} backends and {f} frontends at version {v}",
          { b: backends.length, f: frontends.length, v: version },
        );
        return { dataHandles: handles };
      },
    },

    getRawConfig: {
      description: "Store the full haproxy.cfg as a text file",
      kind: "read",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const client = clientFor(ctx);
        const text = await client.rawConfig();
        const writer = ctx.createFileWriter!("rawConfig", "haproxy.cfg");
        return { dataHandles: [await writer.writeText(text)] };
      },
    },

    upsertBackend: {
      description:
        "Create or update a backend and, when servers is given, make its servers match it. Fields you leave out keep their current values. No reload when nothing changes.",
      arguments: z.object({
        name: nameField.describe("Backend name"),
        mode: z.enum(["http", "tcp"]).optional(),
        balance: z.string().optional().describe(
          "Balance algorithm: roundrobin, leastconn, source, uri, ...",
        ),
        servers: z.array(ServerSpecSchema).optional().describe(
          "Desired servers. Omit to leave servers untouched.",
        ),
        pruneServers: z.boolean().default(true).describe(
          "Delete servers not listed in servers",
        ),
        options: extraFields,
      }),
      execute: async (
        args: {
          name: string;
          mode?: "http" | "tcp";
          balance?: string;
          servers?: ServerSpec[];
          pruneServers: boolean;
          options?: Obj;
        },
        ctx: Ctx,
      ) => {
        const client = clientFor(ctx);
        const { value: actions, reload } = await client
          .withTransaction(async (tx) => {
            const actions: string[] = [];
            const existing = await client.getOrNull<Obj>(
              withTx(paths.backend(args.name), tx),
            );
            const want = mergeObject(existing, {
              name: args.name,
              mode: args.mode,
              balance: args.balance === undefined ? undefined : {
                ...(existing?.balance as Obj ?? {}),
                algorithm: args.balance,
              },
              ...(args.options ?? {}),
            });
            if (!existing) {
              await client.request("POST", withTx(paths.backends(), tx), want);
              actions.push(`create backend ${args.name}`);
            } else if (!jsonEqual(existing, want)) {
              await client.request(
                "PUT",
                withTx(paths.backend(args.name), tx),
                want,
              );
              actions.push(`update backend ${args.name}`);
            }
            if (args.servers) {
              const current = existing
                ? (await client.get<Obj[]>(
                  withTx(paths.servers(args.name), tx),
                )) ?? []
                : [];
              const have = new Map(current.map((s) => [String(s.name), s]));
              const desired = args.servers.map((s) =>
                serverBody(s, have.get(s.name) ?? null)
              );
              actions.push(
                ...await reconcileChildren(
                  client,
                  tx,
                  "server",
                  paths.servers(args.name),
                  (n) => paths.server(args.name, n),
                  desired,
                  args.pruneServers,
                ),
              );
            }
            return { changed: actions.length > 0, value: actions };
          });
        checkReload(ctx, reload, `Backend ${args.name}`);
        return {
          dataHandles: [
            await storeBackend(ctx, client, args.name),
            await writeChange(
              ctx,
              "upsertBackend",
              `backend ${args.name}`,
              actions,
              reload,
            ),
          ],
        };
      },
    },

    deleteBackend: {
      description: "Delete a backend and its servers. Idempotent.",
      arguments: z.object({ name: nameField.describe("Backend name") }),
      execute: async (args: { name: string }, ctx: Ctx) => {
        const client = clientFor(ctx);
        const { value: actions, reload } = await client.withTransaction(
          async (tx) => {
            const existing = await client.getOrNull<Obj>(
              withTx(paths.backend(args.name), tx),
            );
            if (!existing) return { changed: false, value: [] as string[] };
            await client.request(
              "DELETE",
              withTx(paths.backend(args.name), tx),
            );
            return { changed: true, value: [`delete backend ${args.name}`] };
          },
        );
        checkReload(ctx, reload, `Deleting backend ${args.name}`);
        await ctx.deleteResource?.(`backend-${nameKey(args.name)}`);
        return {
          dataHandles: [
            await writeChange(
              ctx,
              "deleteBackend",
              `backend ${args.name}`,
              actions,
              reload,
            ),
          ],
        };
      },
    },

    upsertServer: {
      description:
        "Create or update one server in an existing backend, leaving the backend's other servers alone",
      arguments: ServerSpecSchema.extend({
        backend: nameField.describe("Backend name"),
      }),
      execute: async (args: ServerSpec & { backend: string }, ctx: Ctx) => {
        const client = clientFor(ctx);
        const { backend, ...spec } = args;
        const { value: actions, reload } = await client.withTransaction(
          async (tx) => {
            if (!await client.getOrNull(withTx(paths.backend(backend), tx))) {
              throw new Error(
                `Backend ${backend} does not exist; create it with upsertBackend`,
              );
            }
            const existing = await client.getOrNull<Obj>(
              withTx(paths.server(backend, spec.name), tx),
            );
            const want = serverBody(spec, existing);
            if (!existing) {
              await client.request(
                "POST",
                withTx(paths.servers(backend), tx),
                want,
              );
              return {
                changed: true,
                value: [`create server ${backend}/${spec.name}`],
              };
            }
            if (jsonEqual(existing, want)) {
              return { changed: false, value: [] as string[] };
            }
            await client.request(
              "PUT",
              withTx(paths.server(backend, spec.name), tx),
              want,
            );
            return {
              changed: true,
              value: [`update server ${backend}/${spec.name}`],
            };
          },
        );
        checkReload(ctx, reload, `Server ${backend}/${spec.name}`);
        return {
          dataHandles: [
            await storeBackend(ctx, client, backend),
            await writeChange(
              ctx,
              "upsertServer",
              `server ${backend}/${spec.name}`,
              actions,
              reload,
            ),
          ],
        };
      },
    },

    deleteServer: {
      description: "Delete one server from a backend. Idempotent.",
      arguments: z.object({
        backend: nameField.describe("Backend name"),
        server: nameField.describe("Server name"),
      }),
      execute: async (args: { backend: string; server: string }, ctx: Ctx) => {
        const client = clientFor(ctx);
        const version = await client.configVersion();
        let actions: string[] = [];
        let reloadId: string | null = null;
        try {
          const res = await client.request(
            "DELETE",
            withVersion(paths.server(args.backend, args.server), version),
          );
          reloadId = res.reloadId;
          actions = [`delete server ${args.backend}/${args.server}`];
        } catch (err) {
          if (!(err instanceof DataPlaneError && err.status === 404)) throw err;
          ctx.logger.info("{b}/{s} does not exist; nothing to delete", {
            b: args.backend,
            s: args.server,
          });
        }
        const reload = await client.waitForReload(reloadId);
        checkReload(ctx, reload, `Deleting ${args.backend}/${args.server}`);
        const handles = [
          await writeChange(
            ctx,
            "deleteServer",
            `server ${args.backend}/${args.server}`,
            actions,
            reload,
          ),
        ];
        if (await client.getOrNull(paths.backend(args.backend))) {
          handles.unshift(await storeBackend(ctx, client, args.backend));
        }
        return { dataHandles: handles };
      },
    },

    upsertFrontend: {
      description:
        "Create or update a frontend and, when binds is given, make its binds match it. Fields you leave out keep their current values. No reload when nothing changes.",
      arguments: z.object({
        name: nameField.describe("Frontend name"),
        mode: z.enum(["http", "tcp"]).optional(),
        defaultBackend: nameField.optional().describe(
          "Backend used when no rule matches",
        ),
        binds: z.array(BindSpecSchema).optional().describe(
          "Desired binds. Omit to leave binds untouched.",
        ),
        pruneBinds: z.boolean().default(true).describe(
          "Delete binds not listed in binds",
        ),
        options: extraFields,
      }),
      execute: async (
        args: {
          name: string;
          mode?: "http" | "tcp";
          defaultBackend?: string;
          binds?: BindSpec[];
          pruneBinds: boolean;
          options?: Obj;
        },
        ctx: Ctx,
      ) => {
        const client = clientFor(ctx);
        const { value: actions, reload } = await client.withTransaction(
          async (tx) => {
            const actions: string[] = [];
            const existing = await client.getOrNull<Obj>(
              withTx(paths.frontend(args.name), tx),
            );
            const want = mergeObject(existing, {
              name: args.name,
              mode: args.mode,
              default_backend: args.defaultBackend,
              ...(args.options ?? {}),
            });
            if (!existing) {
              await client.request("POST", withTx(paths.frontends(), tx), want);
              actions.push(`create frontend ${args.name}`);
            } else if (!jsonEqual(existing, want)) {
              await client.request(
                "PUT",
                withTx(paths.frontend(args.name), tx),
                want,
              );
              actions.push(`update frontend ${args.name}`);
            }
            if (args.binds) {
              const current = existing
                ? (await client.get<Obj[]>(
                  withTx(paths.binds(args.name), tx),
                )) ?? []
                : [];
              const have = new Map(current.map((b) => [String(b.name), b]));
              const desired = args.binds.map((b) =>
                bindBody(b, have.get(bindName(b)) ?? null)
              );
              actions.push(
                ...await reconcileChildren(
                  client,
                  tx,
                  "bind",
                  paths.binds(args.name),
                  (n) => paths.bind(args.name, n),
                  desired,
                  args.pruneBinds,
                ),
              );
            }
            return { changed: actions.length > 0, value: actions };
          },
        );
        checkReload(ctx, reload, `Frontend ${args.name}`);
        return {
          dataHandles: [
            await storeFrontend(ctx, client, args.name),
            await writeChange(
              ctx,
              "upsertFrontend",
              `frontend ${args.name}`,
              actions,
              reload,
            ),
          ],
        };
      },
    },

    deleteFrontend: {
      description: "Delete a frontend and its binds. Idempotent.",
      arguments: z.object({ name: nameField.describe("Frontend name") }),
      execute: async (args: { name: string }, ctx: Ctx) => {
        const client = clientFor(ctx);
        const { value: actions, reload } = await client.withTransaction(
          async (tx) => {
            const existing = await client.getOrNull<Obj>(
              withTx(paths.frontend(args.name), tx),
            );
            if (!existing) return { changed: false, value: [] as string[] };
            await client.request(
              "DELETE",
              withTx(paths.frontend(args.name), tx),
            );
            return { changed: true, value: [`delete frontend ${args.name}`] };
          },
        );
        checkReload(ctx, reload, `Deleting frontend ${args.name}`);
        await ctx.deleteResource?.(`frontend-${nameKey(args.name)}`);
        return {
          dataHandles: [
            await writeChange(
              ctx,
              "deleteFrontend",
              `frontend ${args.name}`,
              actions,
              reload,
            ),
          ],
        };
      },
    },
  },
};
