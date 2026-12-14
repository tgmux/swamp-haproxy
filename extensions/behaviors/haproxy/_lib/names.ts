/**
 * Naming helpers shared by the HAProxy behaviors.
 *
 * @module
 */

/**
 * Turn a file path into a portable swamp instance-name fragment: anything
 * outside letters, digits, `.`, `_` and `-` becomes `-`. Lossy; used for
 * map and ACL refs.
 */
export function slug(value: string): string {
  const s = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(
    /^[-.]+|[-.]+$/g,
    "",
  );
  return s === "" ? "x" : s;
}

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
