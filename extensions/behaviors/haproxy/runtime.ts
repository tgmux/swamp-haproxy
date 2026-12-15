/**
 * HAProxy Runtime API behavior.
 *
 * Talks to HAProxy's admin socket (unix or TCP `stats socket ... level
 * admin`, locally or on another host over SSH) to read live process and proxy statistics and to make live,
 * non-persistent changes: server state, weight and address, health checks,
 * dynamic servers, map entries and ACL entries. Changes take effect
 * immediately with no reload, and are lost when HAProxy restarts unless they
 * are also made in the configuration (see the `@dodgy-cloud/haproxy/dataplane`
 * behavior).
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  createSender,
  escapeWord,
  parseAclEntries,
  parseEndpoint,
  parseInfo,
  parseMapEntries,
  parsePatternLists,
  parseStatCsv,
  patternRef,
  runMutation,
  runQuery,
  RuntimeCommandError,
  type RuntimeSender,
  serverRef,
} from "./_lib/runtime_client.ts";
import { nameKey, patternKey, serverKey } from "./_lib/names.ts";

/** Connection settings shared by every method. */
const GlobalArgsSchema = z.object({
  socket: z.string().min(1).describe(
    "Admin socket: unix:///run/haproxy/admin.sock, a bare absolute path, tcp://host:port, or ssh://[user@]host[:port]/run/haproxy/admin.sock for a unix socket on another host (needs socat there). The socket must be declared with `level admin`.",
  ),
  sshIdentityFile: z.string().min(1).optional().describe(
    "ssh:// only: private key file to log in with. Defaults to the SSH client's own configuration.",
  ),
  sshHostKeys: z.array(z.string()).optional().describe(
    "ssh:// only: the host's public keys (\"<type> <base64> [comment]\"); no other key is accepted. Without them the host must already be in the user's known_hosts.",
  ),
  sshBecome: z.boolean().default(false).describe(
    "ssh:// only: run socat with `sudo -n`, for a socket only root can open.",
  ),
  timeoutMs: z.number().int().positive().default(10_000).describe(
    "Per-command timeout in milliseconds.",
  ),
});

/** Resolved global arguments. */
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const nullableNumber = z.number().nullable();

/** One row of `show stat`: a frontend, backend, server or listener. */
const StatRowSchema = z.object({
  proxy: z.string().describe("Proxy (frontend/backend/listen) name"),
  name: z.string().describe("FRONTEND, BACKEND or the server name"),
  type: z.enum(["frontend", "backend", "server", "listener"]),
  status: z.string().describe("UP, DOWN, DRAIN, MAINT, OPEN, no check, ..."),
  weight: nullableNumber,
  currentSessions: nullableNumber,
  maxSessions: nullableNumber,
  sessionLimit: nullableNumber,
  totalSessions: nullableNumber,
  currentQueue: nullableNumber,
  bytesIn: nullableNumber,
  bytesOut: nullableNumber,
  requestErrors: nullableNumber,
  connectionErrors: nullableNumber,
  responseErrors: nullableNumber,
  checkStatus: z.string().nullable(),
  lastStatusChangeSec: nullableNumber,
  downtimeSec: nullableNumber,
  address: z.string().nullable(),
  mode: z.string().nullable(),
  algorithm: z.string().nullable(),
  http: z.object({
    "1xx": nullableNumber,
    "2xx": nullableNumber,
    "3xx": nullableNumber,
    "4xx": nullableNumber,
    "5xx": nullableNumber,
    other: nullableNumber,
  }),
});

/** A stat row as stored. */
type StatRow = z.infer<typeof StatRowSchema>;

const InfoSchema = z.object({
  name: z.string(),
  version: z.string(),
  releaseDate: z.string().nullable(),
  nodeName: z.string().nullable(),
  pid: nullableNumber,
  uptimeSec: nullableNumber,
  currentConnections: nullableNumber,
  maxConnections: nullableNumber,
  totalConnections: nullableNumber,
  threads: nullableNumber,
  fields: z.record(z.string(), z.string()).describe(
    "Every field `show info` returned",
  ),
  collectedAt: z.iso.datetime(),
});

const ProxySchema = z.object({
  name: z.string(),
  frontend: StatRowSchema.nullable(),
  backend: StatRowSchema.nullable(),
  servers: z.array(StatRowSchema),
  collectedAt: z.iso.datetime(),
});

const StatsSummarySchema = z.object({
  proxies: z.array(z.string()),
  frontends: z.number(),
  backends: z.number(),
  servers: z.number(),
  serversUp: z.number(),
  serversDown: z.number(),
  serversDrain: z.number(),
  serversMaint: z.number(),
  collectedAt: z.iso.datetime(),
});

const ServerSchema = StatRowSchema.extend({
  backend: z.string(),
  collectedAt: z.iso.datetime(),
});

const PatternListSchema = z.object({
  id: z.number(),
  file: z.string(),
  description: z.string(),
  entryCount: nullableNumber,
});

const PatternListsSchema = z.object({
  kind: z.enum(["map", "acl"]),
  items: z.array(PatternListSchema),
  collectedAt: z.iso.datetime(),
});

const MapSchema = z.object({
  ref: z.string().describe("Identifier the map was read with"),
  id: nullableNumber,
  file: z.string().nullable(),
  entries: z.array(z.object({ key: z.string(), value: z.string() })),
  entryCount: z.number(),
  collectedAt: z.iso.datetime(),
});

const AclSchema = z.object({
  ref: z.string().describe("Identifier the ACL was read with"),
  id: nullableNumber,
  file: z.string().nullable(),
  entries: z.array(z.string()),
  entryCount: z.number(),
  collectedAt: z.iso.datetime(),
});

const CommandOutputSchema = z.object({
  command: z.string(),
  output: z.string(),
  executedAt: z.iso.datetime(),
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
};

const nameField = z.string().regex(/^[A-Za-z0-9_.:-]+$/);
const ServerTargetArgs = z.object({
  backend: nameField.describe("Backend name"),
  server: nameField.describe("Server name"),
});
const mapRef = z.string().min(1).describe(
  "Map file path as HAProxy loaded it (e.g. /etc/haproxy/maps/hosts.map), or #<id>",
);
const aclRef = z.string().min(1).describe(
  "ACL file path as HAProxy loaded it, or #<id> (see listAcls)",
);

const STATE_REPLIES = [/^No need to change/i];
const ADDR_REPLIES = [/changed from/i, /^no need to change/i];

/** Build the sender the global arguments describe. */
function senderFrom(g: GlobalArgs, signal?: AbortSignal): RuntimeSender {
  return createSender(parseEndpoint(g.socket), g.timeoutMs, signal, {
    identityFile: g.sshIdentityFile,
    hostKeys: g.sshHostKeys,
    become: g.sshBecome,
  });
}

/** Open a sender for this run. */
function senderFor(ctx: Ctx): RuntimeSender {
  ctx.logger.info("{method}: using HAProxy Runtime API at {socket}", {
    method: ctx.methodName ?? "run",
    socket: ctx.globalArgs.socket,
  });
  return senderFrom(ctx.globalArgs, ctx.signal);
}

function num(v: string | undefined): number | null {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(v: string | undefined): string | null {
  return v === undefined || v === "" ? null : v;
}

const ROW_TYPES = ["frontend", "backend", "server", "listener"] as const;

/** Convert a raw `show stat` row to the stored shape. */
function toStatRow(r: Record<string, string>): StatRow {
  return {
    proxy: r.pxname,
    name: r.svname,
    type: ROW_TYPES[Number(r.type)] ?? "server",
    status: r.status ?? "",
    weight: num(r.weight),
    currentSessions: num(r.scur),
    maxSessions: num(r.smax),
    sessionLimit: num(r.slim),
    totalSessions: num(r.stot),
    currentQueue: num(r.qcur),
    bytesIn: num(r.bin),
    bytesOut: num(r.bout),
    requestErrors: num(r.ereq),
    connectionErrors: num(r.econ),
    responseErrors: num(r.eresp),
    checkStatus: str(r.check_status),
    lastStatusChangeSec: num(r.lastchg),
    downtimeSec: num(r.downtime),
    address: str(r.addr),
    mode: str(r.mode),
    algorithm: str(r.algo),
    http: {
      "1xx": num(r.hrsp_1xx),
      "2xx": num(r.hrsp_2xx),
      "3xx": num(r.hrsp_3xx),
      "4xx": num(r.hrsp_4xx),
      "5xx": num(r.hrsp_5xx),
      other: num(r.hrsp_other),
    },
  };
}

/** Fetch all stat rows. */
async function readStats(send: RuntimeSender): Promise<StatRow[]> {
  return parseStatCsv(await runQuery(send, "show stat")).map(toStatRow);
}

/** Fetch one server's stat row, or null if it does not exist. */
async function findServer(
  send: RuntimeSender,
  backend: string,
  server: string,
): Promise<StatRow | null> {
  const rows = await readStats(send);
  return rows.find((r) =>
    r.type === "server" && r.proxy === backend && r.name === server
  ) ?? null;
}

/** Re-read a server and store it as `server-<server>@<backend>`. */
async function writeServer(
  ctx: Ctx,
  send: RuntimeSender,
  backend: string,
  server: string,
): Promise<{ name: string }> {
  const row = await findServer(send, backend, server);
  if (!row) {
    throw new Error(`Server ${backend}/${server} not found after the change`);
  }
  return ctx.writeResource("server", serverInstance(backend, server), {
    ...row,
    backend,
    collectedAt: new Date().toISOString(),
  });
}

function serverInstance(backend: string, server: string): string {
  return `server-${serverKey(backend, server)}`;
}

/** Resolve a map/ACL ref to its listing entry, if HAProxy has it. */
async function lookupPattern(
  send: RuntimeSender,
  kind: "map" | "acl",
  ref: string,
): Promise<{ id: number | null; file: string | null }> {
  const lists = parsePatternLists(await runQuery(send, `show ${kind}`));
  const hit = ref.startsWith("#")
    ? lists.find((l) => l.id === Number(ref.slice(1)))
    : lists.find((l) => l.file === ref);
  if (!hit) {
    throw new Error(
      `HAProxy has no ${kind} "${ref}". Run list${
        kind === "map" ? "Maps" : "Acls"
      } to see what is loaded.`,
    );
  }
  return { id: hit.id, file: hit.file === "" ? null : hit.file };
}

function patternInstance(kind: "map" | "acl", ref: string): string {
  return `${kind}-${patternKey(ref)}`;
}

/** Read and store a map as `map-<ref>`. */
async function writeMap(
  ctx: Ctx,
  send: RuntimeSender,
  ref: string,
): Promise<{ name: string }> {
  const where = await lookupPattern(send, "map", ref);
  const entries = parseMapEntries(
    await runQuery(send, `show map ${patternRef(ref)}`),
  );
  return ctx.writeResource("map", patternInstance("map", ref), {
    ref,
    ...where,
    entries,
    entryCount: entries.length,
    collectedAt: new Date().toISOString(),
  });
}

/** Read and store an ACL as `acl-<ref>`. */
async function writeAcl(
  ctx: Ctx,
  send: RuntimeSender,
  ref: string,
): Promise<{ name: string }> {
  const where = await lookupPattern(send, "acl", ref);
  const entries = parseAclEntries(
    await runQuery(send, `show acl ${patternRef(ref)}`),
  );
  return ctx.writeResource("acl", patternInstance("acl", ref), {
    ref,
    ...where,
    entries,
    entryCount: entries.length,
    collectedAt: new Date().toISOString(),
  });
}

/** HAProxy Runtime API behavior: live stats and live changes. */
export const behavior = {
  type: "@dodgy-cloud/haproxy/runtime",
  version: "2026.12.14.5",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.2",
      description:
        "Server instances are named server-<server>@<backend>; global arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.3",
      description:
        "Map and ACL instances are named one-to-one from their file path; global arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.5",
      description:
        "ssh:// sockets and the optional sshIdentityFile, sshHostKeys and sshBecome global arguments; existing arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    info: {
      description: "HAProxy process information from `show info`",
      schema: InfoSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    statsSummary: {
      description: "Counts of proxies and servers by state from `show stat`",
      schema: StatsSummarySchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    proxy: {
      description:
        "One proxy's frontend, backend and server statistics (instance proxy-<name>)",
      schema: ProxySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    server: {
      description:
        "One server's live state after a change (instance server-<server>@<backend>)",
      schema: ServerSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    patternLists: {
      description: "Maps or ACLs HAProxy has loaded (instance maps or acls)",
      schema: PatternListsSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    map: {
      description: "A map's live entries (instance map-<ref>)",
      schema: MapSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    acl: {
      description: "An ACL's live entries (instance acl-<ref>)",
      schema: AclSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    commandOutput: {
      description: "Output of a raw Runtime API command",
      schema: CommandOutputSchema,
      lifetime: "30d",
      garbageCollection: 20,
    },
  },
  checks: {
    "admin-socket": {
      description:
        "The Runtime API socket answers and grants admin level, which changes need",
      labels: ["live"],
      execute: async (context: { globalArgs: GlobalArgs }) => {
        const { socket } = context.globalArgs;
        let level: string;
        try {
          const send = senderFrom(context.globalArgs);
          level = (await send("show cli level")).trim();
        } catch (err) {
          return {
            pass: false,
            errors: [
              `Cannot reach the HAProxy Runtime API at ${socket}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            ],
          };
        }
        if (level !== "admin") {
          return {
            pass: false,
            errors: [
              `${socket} grants "${level}" level; declare it with \`stats socket ... level admin\``,
            ],
          };
        }
        return { pass: true };
      },
    },
  },
  methods: {
    info: {
      description: "Read HAProxy process information (`show info`)",
      kind: "read",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const send = senderFor(ctx);
        const f = parseInfo(await runQuery(send, "show info"));
        if (!f.Version) {
          throw new Error("`show info` returned no Version: is this HAProxy?");
        }
        const handle = await ctx.writeResource("info", "info", {
          name: f.Name ?? "HAProxy",
          version: f.Version,
          releaseDate: f.Release_date ?? null,
          nodeName: f.node ?? null,
          pid: num(f.Pid),
          uptimeSec: num(f.Uptime_sec),
          currentConnections: num(f.CurrConns),
          maxConnections: num(f.Maxconn),
          totalConnections: num(f.CumConns),
          threads: num(f.Nbthread),
          fields: f,
          collectedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    stats: {
      description:
        "Read frontend, backend and server statistics (`show stat`), one proxy-<name> resource per proxy plus a summary",
      kind: "read",
      arguments: z.object({
        proxies: z.array(nameField).optional().describe(
          "Only these proxies. Without it, every proxy is written and proxies that no longer exist are removed.",
        ),
      }),
      execute: async (args: { proxies?: string[] }, ctx: Ctx) => {
        const send = senderFor(ctx);
        const rows = await readStats(send);
        const now = new Date().toISOString();
        const byProxy = new Map<string, StatRow[]>();
        for (const r of rows) {
          if (args.proxies && !args.proxies.includes(r.proxy)) continue;
          byProxy.set(r.proxy, [...(byProxy.get(r.proxy) ?? []), r]);
        }
        if (args.proxies) {
          const missing = args.proxies.filter((p) => !byProxy.has(p));
          if (missing.length > 0) {
            throw new Error(`No such proxy: ${missing.join(", ")}`);
          }
        }
        const handles: { name: string }[] = [];
        for (const [name, list] of byProxy) {
          handles.push(
            await ctx.writeResource("proxy", `proxy-${nameKey(name)}`, {
              name,
              frontend: list.find((r) => r.type === "frontend") ?? null,
              backend: list.find((r) => r.type === "backend") ?? null,
              servers: list.filter((r) => r.type === "server"),
              collectedAt: now,
            }),
          );
        }
        if (!args.proxies) {
          const previous = await ctx.readResource?.("stats-summary") as
            | { proxies?: string[] }
            | null
            | undefined;
          for (const old of previous?.proxies ?? []) {
            if (!byProxy.has(old)) {
              await ctx.deleteResource?.(`proxy-${nameKey(old)}`);
            }
          }
          const servers = rows.filter((r) => r.type === "server");
          const st = (s: string) =>
            servers.filter((r) => r.status.toUpperCase().startsWith(s)).length;
          const up = st("UP") + st("NO CHECK");
          handles.push(
            await ctx.writeResource("statsSummary", "stats-summary", {
              proxies: [...byProxy.keys()],
              frontends: rows.filter((r) => r.type === "frontend").length,
              backends: rows.filter((r) => r.type === "backend").length,
              servers: servers.length,
              serversUp: up,
              serversDown: st("DOWN"),
              serversDrain: st("DRAIN"),
              serversMaint: st("MAINT"),
              collectedAt: now,
            }),
          );
        }
        ctx.logger.info("Stored stats for {count} proxies", {
          count: byProxy.size,
        });
        return { dataHandles: handles };
      },
    },

    setServerState: {
      description:
        "Put a server in ready, drain or maint admin state (`set server <b>/<s> state`)",
      arguments: ServerTargetArgs.extend({
        state: z.enum(["ready", "drain", "maint"]).describe(
          "ready: take traffic; drain: finish existing sessions, take no new ones; maint: out of service",
        ),
      }),
      execute: async (
        args: { backend: string; server: string; state: string },
        ctx: Ctx,
      ) => {
        const send = senderFor(ctx);
        const ref = serverRef(args.backend, args.server);
        await runMutation(
          send,
          `set server ${ref} state ${args.state}`,
          STATE_REPLIES,
        );
        ctx.logger.info("Set {ref} to {state}", { ref, state: args.state });
        return {
          dataHandles: [
            await writeServer(ctx, send, args.backend, args.server),
          ],
        };
      },
    },

    setServerWeight: {
      description:
        "Change a server's weight, absolute (0-256) or as a percentage of its configured weight",
      arguments: ServerTargetArgs.extend({
        weight: z.string().regex(/^\d{1,3}%?$/).describe(
          "Weight such as 50 or 50%",
        ),
      }),
      execute: async (
        args: { backend: string; server: string; weight: string },
        ctx: Ctx,
      ) => {
        const send = senderFor(ctx);
        const ref = serverRef(args.backend, args.server);
        await runMutation(send, `set server ${ref} weight ${args.weight}`);
        ctx.logger.info("Set {ref} weight to {weight}", {
          ref,
          weight: args.weight,
        });
        return {
          dataHandles: [
            await writeServer(ctx, send, args.backend, args.server),
          ],
        };
      },
    },

    setServerAddress: {
      description: "Change a server's address and optionally its port",
      arguments: ServerTargetArgs.extend({
        address: z.string().min(1).describe("IP address or resolvable name"),
        port: z.number().int().min(1).max(65535).optional(),
      }),
      execute: async (
        args: {
          backend: string;
          server: string;
          address: string;
          port?: number;
        },
        ctx: Ctx,
      ) => {
        const send = senderFor(ctx);
        const ref = serverRef(args.backend, args.server);
        const port = args.port === undefined ? "" : ` port ${args.port}`;
        const reply = await runMutation(
          send,
          `set server ${ref} addr ${escapeWord(args.address)}${port}`,
          ADDR_REPLIES,
        );
        ctx.logger.info("Set {ref} address: {reply}", {
          ref,
          reply: reply || "unchanged",
        });
        return {
          dataHandles: [
            await writeServer(ctx, send, args.backend, args.server),
          ],
        };
      },
    },

    setServerHealthCheck: {
      description: "Enable or disable a server's active health checks",
      arguments: ServerTargetArgs.extend({
        enabled: z.boolean(),
      }),
      execute: async (
        args: { backend: string; server: string; enabled: boolean },
        ctx: Ctx,
      ) => {
        const send = senderFor(ctx);
        const ref = serverRef(args.backend, args.server);
        await runMutation(
          send,
          `${args.enabled ? "enable" : "disable"} health ${ref}`,
        );
        ctx.logger.info("{action} health checks on {ref}", {
          action: args.enabled ? "Enabled" : "Disabled",
          ref,
        });
        return {
          dataHandles: [
            await writeServer(ctx, send, args.backend, args.server),
          ],
        };
      },
    },

    addServer: {
      description:
        "Add a dynamic server to a backend (HAProxy 2.6+). Idempotent: a server that already exists at the same address is left alone.",
      arguments: ServerTargetArgs.extend({
        address: z.string().min(1).describe("IP address or resolvable name"),
        port: z.number().int().min(1).max(65535).optional(),
        weight: z.number().int().min(0).max(256).optional(),
        maxconn: z.number().int().positive().optional(),
        check: z.boolean().default(false).describe(
          "Enable active health checks",
        ),
        backup: z.boolean().default(false),
        extraOptions: z.array(z.string()).default([]).describe(
          'Further `server` keywords, one word per element, e.g. ["inter", "2s"]',
        ),
        enable: z.boolean().default(true).describe(
          "Take the server out of maintenance once added",
        ),
      }),
      execute: async (
        args: {
          backend: string;
          server: string;
          address: string;
          port?: number;
          weight?: number;
          maxconn?: number;
          check: boolean;
          backup: boolean;
          extraOptions: string[];
          enable: boolean;
        },
        ctx: Ctx,
      ) => {
        const send = senderFor(ctx);
        const ref = serverRef(args.backend, args.server);
        const host = args.port !== undefined && args.address.includes(":") &&
            !args.address.startsWith("[")
          ? `[${args.address}]`
          : args.address;
        const addr = args.port === undefined ? host : `${host}:${args.port}`;
        const existing = await findServer(send, args.backend, args.server);
        if (existing) {
          if (existing.address === addr) {
            ctx.logger.info("{ref} already exists at {addr}", { ref, addr });
            return {
              dataHandles: [
                await writeServer(ctx, send, args.backend, args.server),
              ],
            };
          }
          throw new Error(
            `${ref} already exists at ${existing.address}; use setServerAddress or removeServer first`,
          );
        }
        const words = [`add server ${ref} ${escapeWord(addr)}`];
        if (args.weight !== undefined) words.push(`weight ${args.weight}`);
        if (args.maxconn !== undefined) words.push(`maxconn ${args.maxconn}`);
        if (args.check) words.push("check");
        if (args.backup) words.push("backup");
        words.push(...args.extraOptions.map(escapeWord));
        await runMutation(send, words.join(" "), [/New server registered/i]);
        if (args.enable) {
          if (args.check) await runMutation(send, `enable health ${ref}`);
          await runMutation(send, `enable server ${ref}`);
        }
        ctx.logger.info("Added {ref} at {addr}", { ref, addr });
        return {
          dataHandles: [
            await writeServer(ctx, send, args.backend, args.server),
          ],
        };
      },
    },

    removeServer: {
      description:
        "Remove a dynamic server: put it in maintenance, optionally kill its sessions, then delete it. Idempotent.",
      arguments: ServerTargetArgs.extend({
        shutdownSessions: z.boolean().default(false).describe(
          "Kill the server's open sessions first; otherwise removal fails while any remain",
        ),
      }),
      execute: async (
        args: { backend: string; server: string; shutdownSessions: boolean },
        ctx: Ctx,
      ) => {
        const send = senderFor(ctx);
        const ref = serverRef(args.backend, args.server);
        if (!await findServer(send, args.backend, args.server)) {
          ctx.logger.info("{ref} does not exist; nothing to remove", { ref });
        } else {
          await runMutation(
            send,
            `set server ${ref} state maint`,
            STATE_REPLIES,
          );
          if (args.shutdownSessions) {
            await runMutation(send, `shutdown sessions server ${ref}`);
          }
          try {
            await runMutation(send, `del server ${ref}`, [/Server deleted/i]);
          } catch (err) {
            if (err instanceof RuntimeCommandError) {
              throw new Error(
                `${err.message}. ${ref} was left in maintenance; wait for its sessions to end or rerun with shutdownSessions=true.`,
              );
            }
            throw err;
          }
          ctx.logger.info("Removed {ref}", { ref });
        }
        await ctx.deleteResource?.(serverInstance(args.backend, args.server));
        return { dataHandles: [] };
      },
    },

    listMaps: {
      description: "List the maps HAProxy has loaded (`show map`)",
      kind: "list",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const send = senderFor(ctx);
        const items = parsePatternLists(await runQuery(send, "show map"));
        const handle = await ctx.writeResource("patternLists", "maps", {
          kind: "map",
          items,
          collectedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    getMap: {
      description: "Read a map's live entries (`show map <map>`)",
      kind: "read",
      arguments: z.object({ map: mapRef }),
      execute: async (args: { map: string }, ctx: Ctx) => {
        const send = senderFor(ctx);
        return { dataHandles: [await writeMap(ctx, send, args.map)] };
      },
    },

    setMapEntry: {
      description:
        "Set a map key to a value, adding the key if it is missing. Live only: the map file is not rewritten.",
      arguments: z.object({
        map: mapRef,
        key: z.string().min(1),
        value: z.string().min(1),
      }),
      execute: async (
        args: { map: string; key: string; value: string },
        ctx: Ctx,
      ) => {
        const send = senderFor(ctx);
        const m = patternRef(args.map);
        const k = escapeWord(args.key);
        const v = escapeWord(args.value);
        try {
          await runMutation(send, `set map ${m} ${k} ${v}`);
        } catch (err) {
          if (
            !(err instanceof RuntimeCommandError) ||
            !/entry not found/i.test(err.reply)
          ) throw err;
          await runMutation(send, `add map ${m} ${k} ${v}`);
        }
        ctx.logger.info("Set {key} in {map}", { key: args.key, map: args.map });
        return { dataHandles: [await writeMap(ctx, send, args.map)] };
      },
    },

    deleteMapEntry: {
      description: "Remove a key from a map. Idempotent. Live only.",
      arguments: z.object({ map: mapRef, key: z.string().min(1) }),
      execute: async (args: { map: string; key: string }, ctx: Ctx) => {
        const send = senderFor(ctx);
        await runMutation(
          send,
          `del map ${patternRef(args.map)} ${escapeWord(args.key)}`,
          [/^Key not found/i],
        );
        ctx.logger.info("Removed {key} from {map}", {
          key: args.key,
          map: args.map,
        });
        return { dataHandles: [await writeMap(ctx, send, args.map)] };
      },
    },

    listAcls: {
      description: "List the ACLs HAProxy has loaded (`show acl`)",
      kind: "list",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const send = senderFor(ctx);
        const items = parsePatternLists(await runQuery(send, "show acl"));
        const handle = await ctx.writeResource("patternLists", "acls", {
          kind: "acl",
          items,
          collectedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    getAcl: {
      description: "Read an ACL's live entries (`show acl <acl>`)",
      kind: "read",
      arguments: z.object({ acl: aclRef }),
      execute: async (args: { acl: string }, ctx: Ctx) => {
        const send = senderFor(ctx);
        return { dataHandles: [await writeAcl(ctx, send, args.acl)] };
      },
    },

    addAclEntry: {
      description:
        "Add a pattern to an ACL if it is not already there. Live only.",
      arguments: z.object({ acl: aclRef, value: z.string().min(1) }),
      execute: async (args: { acl: string; value: string }, ctx: Ctx) => {
        const send = senderFor(ctx);
        const ref = patternRef(args.acl);
        const current = parseAclEntries(
          await runQuery(send, `show acl ${ref}`),
        );
        if (current.includes(args.value)) {
          ctx.logger.info("{value} is already in {acl}", {
            value: args.value,
            acl: args.acl,
          });
        } else {
          await runMutation(send, `add acl ${ref} ${escapeWord(args.value)}`);
          ctx.logger.info("Added {value} to {acl}", {
            value: args.value,
            acl: args.acl,
          });
        }
        return { dataHandles: [await writeAcl(ctx, send, args.acl)] };
      },
    },

    deleteAclEntry: {
      description: "Remove a pattern from an ACL. Idempotent. Live only.",
      arguments: z.object({ acl: aclRef, value: z.string().min(1) }),
      execute: async (args: { acl: string; value: string }, ctx: Ctx) => {
        const send = senderFor(ctx);
        await runMutation(
          send,
          `del acl ${patternRef(args.acl)} ${escapeWord(args.value)}`,
          [/^Key not found/i],
        );
        ctx.logger.info("Removed {value} from {acl}", {
          value: args.value,
          acl: args.acl,
        });
        return { dataHandles: [await writeAcl(ctx, send, args.acl)] };
      },
    },

    command: {
      description:
        "Send a raw Runtime API command and store its output. For commands the other methods do not cover; it is sent as written, so `;` runs several commands.",
      arguments: z.object({
        command: z.string().min(1).describe(
          "Command line, e.g. `show sess` or `clear counters`",
        ),
      }),
      execute: async (args: { command: string }, ctx: Ctx) => {
        if (/[\r\n]/.test(args.command)) {
          throw new Error("command must be a single line");
        }
        const send = senderFor(ctx);
        const output = await runQuery(send, args.command);
        const handle = await ctx.writeResource(
          "commandOutput",
          "command-output",
          {
            command: args.command,
            output,
            executedAt: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
