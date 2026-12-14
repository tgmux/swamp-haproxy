/**
 * Client for the HAProxy Runtime API (the "stats socket" / master CLI).
 *
 * One connection is opened per command in non-interactive mode: HAProxy
 * writes the response and closes the socket. Every user-supplied token is
 * escaped so that spaces and semicolons cannot split it into further words
 * or commands.
 *
 * @module
 */

/** Where the Runtime API listens: a unix socket path or a TCP endpoint. */
export type RuntimeEndpoint =
  | { transport: "unix"; path: string }
  | { transport: "tcp"; hostname: string; port: number };

/** Sends one Runtime API command and resolves with HAProxy's raw reply. */
export type RuntimeSender = (command: string) => Promise<string>;

/** Error raised when HAProxy rejects a Runtime API command. */
export class RuntimeCommandError extends Error {
  /** The command that was sent, as written on the wire. */
  readonly command: string;
  /** HAProxy's reply, trimmed. */
  readonly reply: string;

  /** Create an error for `command` that HAProxy answered with `reply`. */
  constructor(command: string, reply: string) {
    super(`HAProxy rejected "${command}": ${reply}`);
    this.name = "RuntimeCommandError";
    this.command = command;
    this.reply = reply;
  }
}

const MAX_REPLY_BYTES = 64 * 1024 * 1024;

/**
 * Parse a socket address. Accepts `unix:///path`, `unix:/path`, a bare
 * absolute path, `tcp://host:port` or `host:port`.
 */
export function parseEndpoint(socket: string): RuntimeEndpoint {
  const s = socket.trim();
  if (s.startsWith("unix://")) return unixEndpoint(s.slice("unix://".length));
  if (s.startsWith("unix:")) return unixEndpoint(s.slice("unix:".length));
  if (s.startsWith("/")) return unixEndpoint(s);
  const hostPort = s.startsWith("tcp://") ? s.slice("tcp://".length) : s;
  const m = hostPort.match(/^\[?([^\]]+?)\]?:(\d{1,5})$/);
  if (!m) {
    throw new Error(
      `Invalid socket "${socket}": use unix:///path/to/admin.sock or tcp://host:port`,
    );
  }
  const port = Number(m[2]);
  if (port < 1 || port > 65535) {
    throw new Error(`Invalid port in socket "${socket}"`);
  }
  return { transport: "tcp", hostname: m[1], port };
}

function unixEndpoint(path: string): RuntimeEndpoint {
  if (!path.startsWith("/")) {
    throw new Error(`Unix socket path must be absolute, got "${path}"`);
  }
  return { transport: "unix", path };
}

/**
 * Build a sender that opens a fresh connection to `endpoint` for every
 * command and reads until HAProxy closes it, or `timeoutMs` passes.
 */
export function createSocketSender(
  endpoint: RuntimeEndpoint,
  timeoutMs: number,
  signal?: AbortSignal,
): RuntimeSender {
  return async (command: string): Promise<string> => {
    signal?.throwIfAborted();
    const conn = endpoint.transport === "unix"
      ? await Deno.connect({ transport: "unix", path: endpoint.path })
      : await Deno.connect({
        transport: "tcp",
        hostname: endpoint.hostname,
        port: endpoint.port,
      });
    let timedOut = false;
    const close = () => {
      try {
        conn.close();
      } catch {
        // already closed
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      close();
    }, timeoutMs);
    const onAbort = () => close();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await writeAll(conn, new TextEncoder().encode(`${command}\n`));
      const chunks: Uint8Array[] = [];
      let total = 0;
      const buf = new Uint8Array(64 * 1024);
      while (true) {
        let n: number | null;
        try {
          n = await conn.read(buf);
        } catch (err) {
          if (timedOut) break;
          if (signal?.aborted) signal.throwIfAborted();
          throw err;
        }
        if (n === null) break;
        total += n;
        if (total > MAX_REPLY_BYTES) {
          throw new Error(
            `Reply to "${command}" exceeded ${MAX_REPLY_BYTES} bytes`,
          );
        }
        chunks.push(buf.slice(0, n));
      }
      if (timedOut) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for HAProxy to answer "${command}"`,
        );
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.length;
      }
      return new TextDecoder().decode(out);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      close();
    }
  };
}

async function writeAll(conn: Deno.Conn, data: Uint8Array): Promise<void> {
  let off = 0;
  while (off < data.length) off += await conn.write(data.subarray(off));
}

/**
 * Escape one Runtime API word. HAProxy splits on unescaped spaces and
 * semicolons and treats backslash as the escape character, so those are
 * escaped; line breaks and other control characters cannot be escaped and
 * are refused.
 */
export function escapeWord(value: string): string {
  if (value.length === 0) {
    throw new Error("Runtime API arguments cannot be empty");
  }
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(
      `Runtime API arguments cannot contain control characters: ${
        JSON.stringify(value)
      }`,
    );
  }
  return value.replace(/[\\ ;]/g, "\\$&");
}

/** Pattern for HAProxy proxy (frontend/backend) and server names. */
export const NAME_PATTERN = /^[A-Za-z0-9_.:-]+$/;

/** Format `backend/server` after validating both names. */
export function serverRef(backend: string, server: string): string {
  for (const [label, v] of [["backend", backend], ["server", server]]) {
    if (!NAME_PATTERN.test(v)) {
      throw new Error(
        `Invalid ${label} name "${v}": use letters, digits, '.', '_', ':' or '-'`,
      );
    }
  }
  return `${backend}/${server}`;
}

/**
 * Validate a map or ACL identifier: an absolute file path as HAProxy loaded
 * it, or `#<id>` for an unnamed one.
 */
export function patternRef(ref: string): string {
  if (/^#\d+$/.test(ref)) return ref;
  if (!ref.startsWith("/")) {
    throw new Error(
      `Invalid map/ACL "${ref}": give the file path HAProxy loaded it from, or #<id>`,
    );
  }
  return escapeWord(ref);
}

/**
 * Run a command whose success reply is empty or matches one of `ok`.
 * Anything else is HAProxy reporting an error.
 */
export async function runMutation(
  send: RuntimeSender,
  command: string,
  ok: RegExp[] = [],
): Promise<string> {
  const reply = (await send(command)).trim();
  if (reply === "" || ok.some((re) => re.test(reply))) return reply;
  throw new RuntimeCommandError(command, reply);
}

/**
 * Run a read command. HAProxy answers read commands with data, so only the
 * well-known error replies are treated as failures.
 */
export async function runQuery(
  send: RuntimeSender,
  command: string,
): Promise<string> {
  const reply = await send(command);
  const first = reply.trimStart().split("\n", 1)[0] ?? "";
  if (KNOWN_ERRORS.some((re) => re.test(first))) {
    throw new RuntimeCommandError(command, reply.trim());
  }
  return reply;
}

const KNOWN_ERRORS = [
  /^Unknown command/i,
  /^Unknown (map|ACL) identifier/i,
  /^No such (backend|server|frontend|proxy|table)/i,
  /^Permission denied/i,
  /^Missing /i,
  /^Require /i,
  /^'[^']+' only supports/i,
];

/** Parse `show info` output into a key/value record. */
export function parseInfo(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** Parse the CSV produced by `show stat` into one record per row. */
export function parseStatCsv(text: string): Record<string, string>[] {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const headerLine = lines.find((l) => l.startsWith("# "));
  if (!headerLine) {
    throw new Error("Unexpected `show stat` reply: no CSV header");
  }
  const header = headerLine.slice(2).split(",");
  const rows: Record<string, string>[] = [];
  for (const line of lines) {
    if (line.startsWith("#")) continue;
    const cells = line.split(",");
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      if (h !== "" && h !== "-") row[h] = cells[i] ?? "";
    });
    rows.push(row);
  }
  return rows;
}

/** A map or ACL as listed by `show map` / `show acl`. */
export interface PatternList {
  /** Numeric id, usable as `#<id>`. */
  id: number;
  /** File the patterns were loaded from; empty for inline ACLs. */
  file: string;
  /** HAProxy's description, including where it is used. */
  description: string;
  /** Number of entries, when HAProxy reports it. */
  entryCount: number | null;
}

/** Parse `show map` or `show acl` (without an argument). */
export function parsePatternLists(text: string): PatternList[] {
  const out: PatternList[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^(\d+)\s+\(([^)]*)\)\s*(.*)$/);
    if (!m) continue;
    const cnt = m[3].match(/entry_cnt=(\d+)/);
    out.push({
      id: Number(m[1]),
      file: m[2],
      description: m[3].trim(),
      entryCount: cnt ? Number(cnt[1]) : null,
    });
  }
  return out;
}

/** Parse `show map <map>` into key/value pairs. */
export function parseMapEntries(
  text: string,
): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^0x[0-9a-f]+\s+(\S+)(?:\s+(.*))?$/i);
    if (m) out.push({ key: m[1], value: m[2] ?? "" });
  }
  return out;
}

/** Parse `show acl <acl>` into its pattern values. */
export function parseAclEntries(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^0x[0-9a-f]+\s+(.+)$/i);
    if (m) out.push(m[1].trim());
  }
  return out;
}
