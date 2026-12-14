#!/bin/sh
# Start a disposable HAProxy + Data Plane API container for smoke tests.
#   Runtime API: tcp://127.0.0.1:19999 (admin), tcp://127.0.0.1:19998 (operator) and unix://$RUN_DIR/admin.sock
#   Data Plane API: http://127.0.0.1:15555 (admin / adminpwd)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=${WORK_DIR:-$here/.work}
rm -rf "$work"; mkdir -p "$work/run" "$work/etc"
cp -r "$here/haproxy/." "$work/etc/"
podman rm -f swamp-haproxy-dev >/dev/null 2>&1 || true
podman run -d --name swamp-haproxy-dev \
  -p 127.0.0.1:18080:8080 -p 127.0.0.1:15555:5555 -p 127.0.0.1:19999:9999 -p 127.0.0.1:19998:9998 \
  -v "$work/etc:/usr/local/etc/haproxy:Z" -v "$work/run:/var/run/haproxy:Z" \
  docker.io/haproxytech/haproxy-debian:3.2 \
  haproxy -S /var/run/haproxy/master.sock -f /usr/local/etc/haproxy/haproxy.cfg
echo "unix socket: $work/run/admin.sock"
