/**
 * Naming helpers shared by the HAProxy behaviors.
 *
 * @module
 */

/**
 * Turn an HAProxy name or file path into a portable swamp instance-name
 * fragment: anything outside letters, digits, `.`, `_` and `-` becomes `-`.
 */
export function slug(value: string): string {
  const s = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(
    /^[-.]+|[-.]+$/g,
    "",
  );
  return s === "" ? "x" : s;
}
