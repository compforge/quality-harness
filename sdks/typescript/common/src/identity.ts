/**
 * An object referenced by a string identifier; the model owns its format and uniqueness scope.
 * @spec The same domain identity yields the same identifier, independent of descriptive metadata.
 */
export interface Identity {
  id(): string;
}
