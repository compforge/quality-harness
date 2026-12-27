import type { Forge } from "./forge.js";
import type { Identity } from "../identity.js";

/**
 * A repository identified by its Forge and path within that Forge.
 * @spec forkedFrom is the direct parent path within the same Forge instance, not repository identity.
 * @see {@link repo://docs/common/system.md}
 */
export class Repository implements Identity {
  readonly forge: Forge;
  readonly path: string;
  /**
   * Direct parent repository path within this same Forge instance; omission/null is unspecified.
   * Cross-Forge import/mirror provenance belongs in separate metadata.
   */
  readonly forkedFrom?: string | null;

  constructor(value: RepositorySnapshot) {
    this.forge = value.forge;
    this.path = value.path;
    this.forkedFrom = value.forkedFrom;
  }

  id(): string {
    return repositoryId(this);
  }
}

/** Identity fields usable without constructing an in-process Repository. */
export type RepositoryKey = Pick<Repository, "forge" | "path">;

/** Repository facts carried by JSON, storage and remote observations; identity methods are not data. */
export type RepositorySnapshot = Omit<Repository, "id">;

/**
 * Derive the Repository.id() value from identity fields.
 * @spec Repository identity is forge.name/path; fork provenance is excluded.
 */
export function repositoryId(repository: RepositoryKey): string {
  return `${repository.forge.name}/${repository.path}`;
}
