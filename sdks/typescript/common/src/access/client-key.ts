import { createHash } from "node:crypto";

/**
 * A runtime reuse promise available before construction.
 * @spec Within one ClientManager, equal keys promise interchangeable instances.
 * @rule Include implementation, target, credentials, dependencies and resource policy.
 * @see {@link repo://docs/common/access.md}
 */
export interface ClientKey {
  readonly clientKey: string;
}

/** Stable configuration identity; credentials never appear in observable keys. */
export function clientKey(protocol: string, configuration: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]),
    );
    return value;
  };
  return `${protocol}:${createHash("sha256").update(JSON.stringify(canonical(configuration))).digest("hex")}`;
}
