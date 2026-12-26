/**
 * An object referenced by a string identifier; the model owns its format and uniqueness scope.
 * @spec The same domain identity yields the same identifier, independent of descriptive metadata.
 * @rule ClientManager.get uses ClientProvider.clientKey for runtime reuse.
 */
export interface Identity {
  id(): string;
}
