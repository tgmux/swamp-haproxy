import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./runtime.ts";
import {
  createSshSender,
  escapeWord,
  parseEndpoint,
  parseMapEntries,
  parsePatternLists,
  parseStatCsv,
} from "./_lib/runtime_client.ts";

const STAT_HEADER =
  "# pxname,svname,qcur,qmax,scur,smax,slim,stot,bin,bout,dreq,dresp,ereq,econ,eresp,wretr,wredis,status,weight,act,bck,chkfail,chkdown,lastchg,downtime,qlimit,pid,iid,sid,throttle,lbtot,tracked,type,rate,rate_lim,rate_max,check_status,check_code,check_duration,hrsp_1xx,hrsp_2xx,hrsp_3xx,hrsp_4xx,hrsp_5xx,hrsp_other,hanafail,req_rate,req_rate_max,req_tot,cli_abrt,srv_abrt,comp_in,comp_out,comp_byp,comp_rsp,lastsess,last_chk,last_agt,qtime,ctime,rtime,ttime,agent_status,agent_code,agent_duration,check_desc,agent_desc,check_rise,check_fall,check_health,agent_rise,agent_fall,agent_health,addr,cookie,mode,algo,";

/** Build one `show stat` CSV row from the fields that matter in tests. */
function statRow(
  proxy: string,
  name: string,
  type: number,
  status: string,
  extra: { weight?: number; addr?: string } = {},
): string {
  const cols = STAT_HEADER.slice(2).split(",");
  const v: Record<string, string> = {
    pxname: proxy,
    svname: name,
    type: String(type),
    status,
    weight: extra.weight === undefined ? "" : String(extra.weight),
    addr: extra.addr ?? "",
    scur: "0",
    stot: "3",
  };
  return cols.map((c) => v[c] ?? "").join(",");
}

function statCsv(rows: string[]): string {
  return [STAT_HEADER, ...rows, ""].join("\n") + "\n";
}

type Handler = (command: string) => string;

/**
 * A fake Runtime API: answers each connection's single command with
 * `handler(command)`, then closes, as HAProxy does.
 */
async function withFakeRuntime(
  handler: Handler,
  fn: (socket: string, commands: string[]) => Promise<void>,
): Promise<void> {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const commands: string[] = [];
  const serve = (async () => {
    for await (const conn of listener) {
      const buf = new Uint8Array(4096);
      let text = "";
      while (!text.includes("\n")) {
        const n = await conn.read(buf);
        if (n === null) break;
        text += new TextDecoder().decode(buf.subarray(0, n));
      }
      const command = text.trimEnd();
      commands.push(command);
      await conn.write(new TextEncoder().encode(handler(command)));
      conn.close();
    }
  })();
  try {
    await fn(`tcp://127.0.0.1:${listener.addr.port}`, commands);
  } finally {
    listener.close();
    await serve.catch(() => {});
  }
}

/**
 * Test context plus a `deleteResource` spy (the testing package's context
 * does not provide one).
 */
function ctxFor(socket: string, extra: Record<string, unknown> = {}) {
  const t = createModelTestContext({
    globalArgs: { socket, timeoutMs: 2000, sshBecome: false },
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

Deno.test("escapeWord escapes separators and refuses line breaks", () => {
  assertEquals(escapeWord("a b;c\\d"), "a\\ b\\;c\\\\d");
  assertThrows(() => escapeWord("x\nshow info"));
  assertThrows(() => escapeWord(""));
});

Deno.test("parseEndpoint accepts unix and tcp forms", () => {
  assertEquals(parseEndpoint("unix:///run/haproxy.sock"), {
    transport: "unix",
    path: "/run/haproxy.sock",
  });
  assertEquals(parseEndpoint("/run/haproxy.sock").transport, "unix");
  assertEquals(parseEndpoint("tcp://10.0.0.1:9999"), {
    transport: "tcp",
    hostname: "10.0.0.1",
    port: 9999,
  });
  assertEquals(parseEndpoint("[::1]:9999"), {
    transport: "tcp",
    hostname: "::1",
    port: 9999,
  });
  assertThrows(() => parseEndpoint("localhost"));
  assertThrows(() => parseEndpoint("tcp://host:70000"));
});

Deno.test("parseEndpoint accepts ssh:// and refuses unsafe remote paths", () => {
  assertEquals(
    parseEndpoint("ssh://majel@lb1.example.com/run/haproxy/admin.sock"),
    {
      transport: "ssh",
      user: "majel",
      hostname: "lb1.example.com",
      port: null,
      path: "/run/haproxy/admin.sock",
    },
  );
  assertEquals(parseEndpoint("ssh://[fd00::1]:2222/run/admin.sock"), {
    transport: "ssh",
    user: null,
    hostname: "fd00::1",
    port: 2222,
    path: "/run/admin.sock",
  });
  for (
    const bad of [
      "ssh://lb1",
      "ssh://lb1/run/a b.sock",
      "ssh://lb1/run/a;reboot",
      "ssh://lb1/run/a,fork",
      "ssh://lb1/run/$(id)",
      "ssh://lb1/run/../etc/x",
      "ssh://-oProxyCommand=x/run/a.sock",
      "ssh://bad user@lb1/run/a.sock",
      "ssh://lb1:99999/run/a.sock",
    ]
  ) assertThrows(() => parseEndpoint(bad), Error, undefined, bad);
});

/**
 * Run `fn` with a fake ssh client: it records its arguments, stdin and the
 * known_hosts file it was given, then prints `reply` and exits with `code`.
 */
async function withFakeSsh(
  reply: string,
  code: number,
  fn: (
    ssh: string,
    log: () => Promise<{ args: string[]; stdin: string; knownHosts: string }>,
  ) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    const ssh = `${dir}/ssh`;
    await Deno.writeTextFile(`${dir}/reply`, reply);
    await Deno.writeTextFile(
      ssh,
      `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done > "${dir}/args"
cat > "${dir}/stdin"
kh=$(printf '%s\\n' "$@" | sed -n 's/^UserKnownHostsFile=//p')
[ -n "$kh" ] && cp "$kh" "${dir}/known_hosts"
cat "${dir}/reply"
[ ${code} = 0 ] || echo "boom from fake ssh" >&2
exit ${code}
`,
    );
    await Deno.chmod(ssh, 0o755);
    await fn(ssh, async () => ({
      args: (await Deno.readTextFile(`${dir}/args`)).trimEnd().split("\n"),
      stdin: await Deno.readTextFile(`${dir}/stdin`),
      knownHosts: await Deno.readTextFile(`${dir}/known_hosts`).catch(() => ""),
    }));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const SSH_EP = {
  transport: "ssh" as const,
  user: "majel",
  hostname: "lb1.example.com",
  port: 2222,
  path: "/run/haproxy/admin.sock",
};

Deno.test("ssh sender pins host keys, uses sudo and sends the command on stdin", async () => {
  await withFakeSsh("admin\n", 0, async (ssh, log) => {
    const send = createSshSender(SSH_EP, {
      sshCommand: ssh,
      identityFile: "/keys/id",
      hostKeys: ["ssh-ed25519 AAAAC3Nza= root@lb1", ""],
      become: true,
    }, 3000);
    assertEquals(await send("show cli level"), "admin\n");
    const { args, stdin, knownHosts } = await log();
    assertEquals(stdin, "show cli level\n");
    assertEquals(
      knownHosts,
      "lb1.example.com ssh-ed25519 AAAAC3Nza= root@lb1\n",
    );
    for (
      const want of [
        "BatchMode=yes",
        "StrictHostKeyChecking=yes",
        "GlobalKnownHostsFile=/dev/null",
        "HostKeyAlias=lb1.example.com",
        "IdentitiesOnly=yes",
      ]
    ) assert(args.includes(want), want);
    assertEquals(args.slice(args.indexOf("-i"), args.indexOf("-i") + 2), [
      "-i",
      "/keys/id",
    ]);
    assertEquals(args.slice(args.indexOf("-p"), args.indexOf("-p") + 2), [
      "-p",
      "2222",
    ]);
    assertEquals(args.slice(args.indexOf("-l"), args.indexOf("-l") + 2), [
      "-l",
      "majel",
    ]);
    assertEquals(args.slice(-3), [
      "--",
      "lb1.example.com",
      "sudo -n socat -t 3 -T 3 - UNIX-CONNECT:/run/haproxy/admin.sock",
    ]);
  });
});

Deno.test("ssh sender without host keys relies on known_hosts and no sudo", async () => {
  await withFakeSsh("ok\n", 0, async (ssh, log) => {
    const send = createSshSender({ ...SSH_EP, user: null, port: null }, {
      sshCommand: ssh,
    }, 10_000);
    await send("show info");
    const { args, knownHosts } = await log();
    assertEquals(knownHosts, "");
    assert(
      !args.includes("-l") && !args.includes("-p") && !args.includes("-i"),
    );
    assert(args.includes("StrictHostKeyChecking=yes"));
    assertEquals(
      args.at(-1),
      "socat -t 10 -T 10 - UNIX-CONNECT:/run/haproxy/admin.sock",
    );
  });
});

Deno.test("ssh sender reports SSH and remote failures", async () => {
  await withFakeSsh("", 255, async (ssh) => {
    const send = createSshSender(SSH_EP, { sshCommand: ssh }, 2000);
    await assertRejects(
      () => send("show info"),
      Error,
      "SSH to lb1.example.com failed: boom",
    );
  });
  await withFakeSsh("", 1, async (ssh) => {
    const send = createSshSender(SSH_EP, { sshCommand: ssh }, 2000);
    await assertRejects(
      () => send("show info"),
      Error,
      "(/run/haproxy/admin.sock) failed: boom",
    );
  });
  assertThrows(() =>
    createSshSender(SSH_EP, { hostKeys: ["ssh-ed25519 AAAA\nevil x"] }, 2000)
  );
});

Deno.test("ssh sender reports ssh's own error when it exits before reading the command", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const ssh = `${dir}/ssh`;
    await Deno.writeTextFile(
      ssh,
      "#!/bin/sh\nexec 0<&-\necho 'Host key verification failed.' >&2\nexit 255\n",
    );
    await Deno.chmod(ssh, 0o755);
    const send = createSshSender(SSH_EP, { sshCommand: ssh }, 2000);
    await assertRejects(
      () => send("show info"),
      Error,
      "SSH to lb1.example.com failed: Host key verification failed.",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("parsers read HAProxy's text formats", () => {
  const rows = parseStatCsv(
    statCsv([statRow("app", "s1", 2, "UP", { weight: 10 })]),
  );
  assertEquals(rows[0].svname, "s1");
  assertEquals(rows[0].weight, "10");
  assertEquals(
    parseMapEntries("0x55aa a.example.com api\n0x55ab b.example.com app\n\n"),
    [
      { key: "a.example.com", value: "api" },
      { key: "b.example.com", value: "app" },
    ],
  );
  const lists = parsePatternLists(
    "# id (file) description\n6 (/etc/haproxy/hosts.map) pattern loaded ... entry_cnt=2\n1 () acl 'src' ... entry_cnt=0\n",
  );
  assertEquals(lists.map((l) => [l.id, l.file, l.entryCount]), [
    [6, "/etc/haproxy/hosts.map", 2],
    [1, "", 0],
  ]);
});

Deno.test("info stores parsed process information", async () => {
  await withFakeRuntime(
    () =>
      "Name: HAProxy\nVersion: 3.2.28\nPid: 7\nUptime_sec: 42\nCurrConns: 3\n\n",
    async (socket) => {
      const { context, getWrittenResources } = ctxFor(socket);
      await behavior.methods.info.execute({}, context);
      const [w] = getWrittenResources();
      assertEquals(w.specName, "info");
      assertEquals(w.data.version, "3.2.28");
      assertEquals(w.data.uptimeSec, 42);
      assertEquals(w.data.currentConnections, 3);
    },
  );
});

Deno.test("setServerState sends the command and stores the server", async () => {
  await withFakeRuntime(
    (cmd) =>
      cmd === "show stat"
        ? statCsv([statRow("app", "s1", 2, "DRAIN", { addr: "192.0.2.1:80" })])
        : "\n",
    async (socket, commands) => {
      const { context, getWrittenResources } = ctxFor(socket);
      await behavior.methods.setServerState.execute(
        { backend: "app", server: "s1", state: "drain" },
        context,
      );
      assertEquals(commands[0], "set server app/s1 state drain");
      const [w] = getWrittenResources();
      assertEquals(w.name, "server-s1@app");
      assertEquals(w.data.status, "DRAIN");
      assertEquals(w.data.backend, "app");
    },
  );
});

Deno.test("an HAProxy error reply fails the method before writing", async () => {
  await withFakeRuntime(() => "No such server.\n\n", async (socket) => {
    const { context, getWrittenResources } = ctxFor(socket);
    await assertRejects(
      () =>
        behavior.methods.setServerState.execute(
          { backend: "app", server: "nope", state: "maint" },
          context,
        ),
      Error,
      "No such server",
    );
    assertEquals(getWrittenResources().length, 0);
  });
});

Deno.test("names that could inject commands are refused", async () => {
  await withFakeRuntime(() => "\n", async (socket, commands) => {
    const { context } = ctxFor(socket);
    await assertRejects(() =>
      behavior.methods.setServerWeight.execute(
        { backend: "app;shutdown", server: "s1", weight: "1" },
        context,
      )
    );
    assertEquals(commands.length, 0);
  });
});

Deno.test("setMapEntry escapes words and falls back to add", async () => {
  const map = "/etc/haproxy/hosts.map";
  await withFakeRuntime(
    (cmd) => {
      if (cmd.startsWith("set map")) return "entry not found.\n\n";
      if (cmd === "show map") {
        return `6 (${map}) pattern loaded entry_cnt=1\n\n`;
      }
      if (cmd.startsWith("show map ")) return "0x1 a\\;b x\n\n";
      return "\n";
    },
    async (socket, commands) => {
      const { context, getWrittenResources } = ctxFor(socket);
      await behavior.methods.setMapEntry.execute(
        { map, key: "a;b", value: "x y" },
        context,
      );
      assertEquals(commands[0], `set map ${map} a\\;b x\\ y`);
      assertEquals(commands[1], `add map ${map} a\\;b x\\ y`);
      const [w] = getWrittenResources();
      assertEquals(w.specName, "map");
      assertEquals(w.data.id, 6);
      assertEquals(w.data.file, map);
    },
  );
});

Deno.test("addAclEntry does not add a value that is already present", async () => {
  const acl = "/etc/haproxy/block.acl";
  await withFakeRuntime(
    (cmd) => {
      if (cmd === "show acl") {
        return `0 (${acl}) pattern loaded entry_cnt=1\n\n`;
      }
      if (cmd.startsWith("show acl ")) return "0x1 192.0.2.10\n\n";
      return "unexpected\n";
    },
    async (socket, commands) => {
      const { context, getWrittenResources } = ctxFor(socket);
      await behavior.methods.addAclEntry.execute(
        { acl, value: "192.0.2.10" },
        context,
      );
      assert(!commands.some((c) => c.startsWith("add acl")));
      assertEquals(getWrittenResources()[0].data.entries, ["192.0.2.10"]);
    },
  );
});

Deno.test("addServer is idempotent and refuses a conflicting address", async () => {
  await withFakeRuntime(
    (cmd) =>
      cmd === "show stat"
        ? statCsv([statRow("api", "s9", 2, "UP", { addr: "192.0.2.9:80" })])
        : "unexpected\n",
    async (socket, commands) => {
      const { context } = ctxFor(socket);
      await behavior.methods.addServer.execute({
        backend: "api",
        server: "s9",
        address: "192.0.2.9",
        port: 80,
        check: false,
        backup: false,
        extraOptions: [],
        enable: true,
      }, context);
      assert(!commands.some((c) => c.startsWith("add server")));
      await assertRejects(
        () =>
          behavior.methods.addServer.execute({
            backend: "api",
            server: "s9",
            address: "192.0.2.99",
            port: 80,
            check: false,
            backup: false,
            extraOptions: [],
            enable: true,
          }, context),
        Error,
        "already exists",
      );
    },
  );
});

Deno.test("addServer builds the add command and enables the server", async () => {
  let added = false;
  await withFakeRuntime(
    (cmd) => {
      if (cmd === "show stat") {
        return statCsv(
          added
            ? [statRow("api", "s2", 2, "UP", { addr: "192.0.2.2:8080" })]
            : [],
        );
      }
      if (cmd.startsWith("add server")) {
        added = true;
        return "New server registered.\n\n";
      }
      return "\n";
    },
    async (socket, commands) => {
      const { context } = ctxFor(socket);
      await behavior.methods.addServer.execute({
        backend: "api",
        server: "s2",
        address: "192.0.2.2",
        port: 8080,
        weight: 20,
        check: true,
        backup: false,
        extraOptions: ["inter", "2s"],
        enable: true,
      }, context);
      assertEquals(
        commands.filter((c) => c !== "show stat"),
        [
          "add server api/s2 192.0.2.2:8080 weight 20 check inter 2s",
          "enable health api/s2",
          "enable server api/s2",
        ],
      );
    },
  );
});

Deno.test("removeServer on a missing server only clears stored data", async () => {
  await withFakeRuntime(() => statCsv([]), async (socket, commands) => {
    const { context, getDeletedResources } = ctxFor(socket);
    await behavior.methods.removeServer.execute(
      { backend: "api", server: "gone", shutdownSessions: false },
      context,
    );
    assertEquals(commands, ["show stat"]);
    assertEquals(getDeletedResources(), ["server-gone@api"]);
  });
});

Deno.test("stats writes one resource per proxy and prunes vanished ones", async () => {
  await withFakeRuntime(
    () =>
      statCsv([
        statRow("web", "FRONTEND", 0, "OPEN"),
        statRow("app", "s1", 2, "UP"),
        statRow("app", "s2", 2, "no check"),
        statRow("app", "s3", 2, "MAINT"),
        statRow("app", "BACKEND", 1, "UP"),
      ]),
    async (socket) => {
      const { context, getWrittenResources, getDeletedResources } = ctxFor(
        socket,
        {
          storedResources: {
            "stats-summary": { proxies: ["web", "app", "old"] },
          },
        },
      );
      await behavior.methods.stats.execute({}, context);
      const written = getWrittenResources();
      assertEquals(written.map((w) => w.name), [
        "proxy-web",
        "proxy-app",
        "stats-summary",
      ]);
      const app = written[1].data as { servers: unknown[] };
      assertEquals(app.servers.length, 3);
      const summary = written[2].data;
      assertEquals(summary.serversUp, 2);
      assertEquals(summary.serversMaint, 1);
      assertEquals(getDeletedResources(), ["proxy-old"]);
    },
  );
});

Deno.test("admin-socket check fails on a non-admin socket", async () => {
  await withFakeRuntime(() => "operator\n", async (socket) => {
    const result = await behavior.checks["admin-socket"].execute({
      globalArgs: { socket, timeoutMs: 2000, sshBecome: false },
    });
    assertEquals(result.pass, false);
  });
  await withFakeRuntime(() => "admin\n", async (socket) => {
    const result = await behavior.checks["admin-socket"].execute({
      globalArgs: { socket, timeoutMs: 2000, sshBecome: false },
    });
    assertEquals(result.pass, true);
  });
});
