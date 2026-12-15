# @dodgy-cloud/haproxy

Manage [HAProxy](https://www.haproxy.org/) from swamp. The extension has two
behavior types, one for each of HAProxy's management interfaces:

| Type                             | Talks to                       | Use it for                                                                                                  |
| -------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `@dodgy-cloud/haproxy/runtime`   | Runtime API (the admin socket) | Live stats; draining servers, weights, addresses, health checks; dynamic servers; map and ACL entries       |
| `@dodgy-cloud/haproxy/dataplane` | Data Plane API v3 (REST)       | The persistent configuration: backends, servers, frontends and binds, written to `haproxy.cfg` and reloaded |

Runtime API changes apply instantly with no reload but are **not persisted**:
they are lost when HAProxy restarts, and map/ACL edits do not rewrite the files
they were loaded from. Use the Data Plane behavior for anything that must
survive a restart.

## Installation

```sh
swamp extension pull @dodgy-cloud/haproxy
```

## Runtime API

HAProxy must expose an admin-level socket, unix or TCP:

```
global
    stats socket /run/haproxy/admin.sock mode 660 level admin
    # or, reachable over the network (restrict access!):
    stats socket ipv4@0.0.0.0:9999 level admin
```

```sh
swamp behavior create @dodgy-cloud/haproxy/runtime lb1 \
  --global-arg socket=unix:///run/haproxy/admin.sock

swamp behavior run lb1 stats
swamp behavior run lb1 setServerState --input backend=app --input server=web1 --input state=drain
swamp behavior run lb1 setServerWeight --input backend=app --input server=web2 --input weight=50%
swamp behavior run lb1 addServer --input backend=app --input server=web3 \
  --input address=web3.example.com --input port=8080 --input check=true
swamp behavior run lb1 setMapEntry --input map=/etc/haproxy/maps/hosts.map \
  --input key=shop.example.com --input value=app
```

### Over SSH

A unix socket on another host is reached with an `ssh://` socket. Each command
runs `socat` on that host over a fresh SSH session, so no admin port has to
listen on the network. The host needs `socat`, and the SSH user must be able to
open the socket, directly or with `sshBecome` (`sudo -n`).

```yaml
globalArguments:
  socket: ssh://ops@lb1.example.com/run/haproxy/admin.sock
  sshIdentityFile: /home/ops/.ssh/id_ed25519
  sshHostKeys:
    - ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA... root@lb1
  sshBecome: true
```

SSH runs in batch mode and never prompts. With `sshHostKeys` only those keys are
accepted, and the user's known_hosts is neither read nor written; without them
the host must already be in known_hosts. Other settings, such as a jump host,
come from the user's `~/.ssh/config`. The remote path may only contain letters,
digits and `. _ / @ + -`.

| Global argument   | Default  | Meaning                                                                           |
| ----------------- | -------- | --------------------------------------------------------------------------------- |
| `socket`          | required | `unix:///path`, a bare path, `tcp://host:port` or `ssh://[user@]host[:port]/path` |
| `timeoutMs`       | `10000`  | Per-command timeout                                                               |
| `sshIdentityFile` | none     | `ssh://` only: private key to log in with                                         |
| `sshHostKeys`     | none     | `ssh://` only: accepted host keys                                                 |
| `sshBecome`       | `false`  | `ssh://` only: run socat with `sudo -n`                                           |

### Methods

| Method                 | What it does                                                                  |
| ---------------------- | ----------------------------------------------------------------------------- |
| `info`                 | `show info` into the `info` resource                                          |
| `stats`                | `show stat` into one `proxy-<name>` resource per proxy plus `stats-summary`   |
| `setServerState`       | `ready`, `drain` or `maint`                                                   |
| `setServerWeight`      | Absolute (`0`-`256`) or relative (`50%`) weight                               |
| `setServerAddress`     | New address and optional port                                                 |
| `setServerHealthCheck` | Enable or disable active health checks                                        |
| `addServer`            | Add a dynamic server (HAProxy 2.6+); a rerun with the same address is a no-op |
| `removeServer`         | Maintenance, optionally kill sessions, then delete; idempotent                |
| `listMaps`, `getMap`   | Loaded maps and a map's entries                                               |
| `setMapEntry`          | Set a key, adding it when missing                                             |
| `deleteMapEntry`       | Remove a key; idempotent                                                      |
| `listAcls`, `getAcl`   | Loaded ACLs and an ACL's patterns                                             |
| `addAclEntry`          | Add a pattern unless present                                                  |
| `deleteAclEntry`       | Remove a pattern; idempotent                                                  |
| `command`              | Send any Runtime API command and store its output                             |

Every argument sent to HAProxy is escaped, so a value cannot add further words
or commands; `command` is the only method that sends text as written. Changes
are checked first by the `admin-socket` pre-flight check, which fails when the
socket is unreachable or is not `level admin`.

Map keys that contain spaces are stored correctly, but `show map` cannot show
where such a key ends, so `getMap` splits it at the first space.

## Data Plane API

Keep the password in a vault:

```sh
swamp vault put prod haproxy-dataplane-password
swamp behavior create @dodgy-cloud/haproxy/dataplane lb1-config \
  --global-arg url=https://lb1.example.com:5555 \
  --global-arg username=admin \
  --global-arg 'password=${{ vault.get(prod, haproxy-dataplane-password) }}'

swamp behavior run lb1-config sync
swamp behavior run lb1-config upsertBackend --input name=app --input mode=http \
  --input balance=roundrobin \
  --input 'servers=[{"name":"web1","address":"web1.example.com","port":8080,"check":true},
                    {"name":"web2","address":"web2.example.com","port":8080,"check":true}]'
swamp behavior run lb1-config upsertFrontend --input name=www --input defaultBackend=app \
  --input 'binds=[{"port":80}]'
```

| Method                            | What it does                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------ |
| `info`                            | API and HAProxy versions, uptime, configuration version                        |
| `sync`                            | Every backend and frontend into `backend-<name>` / `frontend-<name>` resources |
| `getRawConfig`                    | `haproxy.cfg` as a stored text file                                            |
| `upsertBackend`                   | Create/update a backend; with `servers`, make its servers match                |
| `upsertServer`, `deleteServer`    | One server, leaving the backend's others alone                                 |
| `upsertFrontend`                  | Create/update a frontend; with `binds`, make its binds match                   |
| `deleteBackend`, `deleteFrontend` | Remove a section; idempotent                                                   |

How writes behave:

- **One transaction per method.** All of a method's changes are committed
  together, so HAProxy reloads at most once.
- **No-op runs do not reload.** When nothing differs, the transaction is
  discarded; the `change` resource records `changed: false`.
- **Merge semantics.** Fields you leave out keep their current values. Any other
  Data Plane API v3 field can be set through `options` (e.g.
  `{"adv_check":"httpchk","httpchk_params":{"method":"GET","uri":"/healthz"}}`);
  a `null` there removes the field.
- **Pruning.** When `servers` (or `binds`) is given, children not listed are
  deleted unless `pruneServers` (`pruneBinds`) is `false`.
- **Reloads are awaited.** A failed reload fails the method. Configure the Data
  Plane API with HAProxy's master socket (`master_runtime`), or it cannot detect
  failed reloads.

The `api-reachable` pre-flight check verifies the URL and credentials before any
write.

## Using the data

```yaml
# In a workflow: drain every server the last stats run saw as DOWN
servers: ${{ data.latest("lb1", "proxy-app").attributes.servers.filter(s, s.status == "DOWN").map(s, s.name) }}
```

### Backend and frontend data

`backend-<name>` and `frontend-<name>` hold the fields the methods set, with
declared types, plus `config`: the object exactly as the Data Plane API returned
it, for anything else.

| Resource | Fields                                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------- |
| Backend  | `name`, `mode`, `balance`, `servers`, `config`, `syncedAt`                                                  |
| Server   | `name`, `address`, `port`, `weight`, `maxconn`, `check`, `backup`, `ssl`, `verify`, `maintenance`, `config` |
| Frontend | `name`, `mode`, `defaultBackend`, `binds`, `config`, `syncedAt`                                             |
| Bind     | `name`, `address`, `port`, `ssl`, `sslCertificate`, `config`                                                |

A field the configuration does not set is `null`; `mode` is `null` when the
section inherits it from `defaults`. `check`, `backup`, `ssl` and `maintenance`
are booleans. The backend's `config` leaves out `servers`, and the frontend's
leaves out `binds`.

```yaml
# Backup servers in backend app, and a field only config holds
backups: ${{ data.latest("lb1-config", "backend-app").attributes.servers.filter(s, s.backup == true).map(s, s.name) }}
from: ${{ data.latest("lb1-config", "backend-app").attributes.config.from }}
```

### Instance names

| Data              | Instance name                       | Example                     |
| ----------------- | ----------------------------------- | --------------------------- |
| One server        | `server-<server>@<backend>`         | `server-web1@app`           |
| One proxy (stats) | `proxy-<name>`                      | `proxy-app`                 |
| Backend, frontend | `backend-<name>`, `frontend-<name>` | `backend-app`               |
| Map, ACL by path  | `map-<path>`, `acl-<path>`          | `map-etc-haproxy-hosts.map` |
| Map, ACL by id    | `map-@<id>`, `acl-@<id>`            | `acl-@3`                    |

Proxy and server names keep their letters, digits, `.`, `_` and `-`; any other
character (in practice `:`) becomes `~` plus its hex code, as does a final `.`,
so `a:b` is stored as `a~3ab`.

Map and ACL paths drop their leading `/` and turn each further `/` into `-`.
Letters, digits, `.` and `_` are kept; any other character, `-` included,
becomes `~` plus its hex code, so `/etc/haproxy/allow-list.acl` is stored as
`acl-etc-haproxy-allow~2dlist.acl`.

Two different names, backend/server pairs or map/ACL refs never share an
instance.

Older versions named things differently, and data stored under the old names is
not renamed or deleted:

- Before 2026.12.14.2, servers were `server-<backend>-<server>`.
- Before 2026.12.14.3, maps and ACLs referenced by id were `map-<id>` and
  `acl-<id>`, and any path containing `-`, spaces or other characters was stored
  with them turned into `-`. Paths made only of letters, digits, `.`, `_` and
  `/` keep their names.
- Before 2026.12.14.4, backend and frontend data held the Data Plane API's own
  fields at the top level (`default_backend`, `balance.algorithm`,
  `check:
  "enabled"`, …). They are now under `config`, with the declared
  fields above alongside; run `sync` to rewrite them.

After upgrading, rerun the method to store the data under its new name or shape,
then clear any old instance with `swamp data delete` if you no longer need it.

## Development

`dev/up.sh` starts a disposable HAProxy 3.2 + Data Plane API container with
podman; `dev/down.sh` removes it. Unit tests need no HAProxy:

```sh
~/.swamp/deno/deno test --allow-net --allow-read --allow-env extensions/behaviors/haproxy/
```

## License

MIT — see LICENSE.
