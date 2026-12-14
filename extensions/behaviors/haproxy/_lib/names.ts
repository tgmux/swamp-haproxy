/**
 * Naming helpers shared by the HAProxy behaviors.
 *
 * @module
 */

/**
 * Encode an HAProxy proxy or server name as an instance-name fragment,
 * one-to-one. Letters, digits, `.`, `_` and `-` are kept; any other byte
 * (in practice `:`) becomes `~` and two hex digits, as does a final `.`
 * (Windows drops trailing dots). The result never contains `@`, so
 * {@link serverKey} can use it as a separator.
 */
export function nameKey(value: string): string {
  if (value === "") return "~";
  let out = "";
  for (const byte of new TextEncoder().encode(value)) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9._-]/.test(ch)
      ? ch
      : `~${byte.toString(16).padStart(2, "0")}`;
  }
  return out.endsWith(".") ? `${out.slice(0, -1)}~2e` : out;
}

/**
 * Instance-name fragment for one server, `<server>@<backend>`. Distinct
 * pairs always give distinct fragments.
 */
export function serverKey(backend: string, server: string): string {
  return `${nameKey(server)}@${nameKey(backend)}`;
}

/**
 * Encode a map or ACL ref as an instance-name fragment, one-to-one.
 * `#<id>` becomes `@<id>`. A file path drops its leading `/`, then each
 * `/` becomes `-`; letters, digits, `.` and `_` are kept; any other byte,
 * a literal `-` included, becomes `~` and two hex digits, as does a final
 * `.`. So `/etc/haproxy/hosts.map` is `etc-haproxy-hosts.map` and
 * `/etc/allow-list.acl` is `etc-allow~2dlist.acl`.
 */
export function patternKey(ref: string): string {
  if (/^#\d+$/.test(ref)) return `@${ref.slice(1)}`;
  if (!ref.startsWith("/")) {
    throw new Error(`Not a map/ACL file path or #<id>: "${ref}"`);
  }
  let out = "";
  for (const byte of new TextEncoder().encode(ref.slice(1))) {
    const ch = String.fromCharCode(byte);
    out += ch === "/"
      ? "-"
      : /[A-Za-z0-9._]/.test(ch)
      ? ch
      : `~${byte.toString(16).padStart(2, "0")}`;
  }
  if (out === "") return "~2f";
  return out.endsWith(".") ? `${out.slice(0, -1)}~2e` : out;
}
