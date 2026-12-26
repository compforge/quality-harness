"""Shared contract for objects referenced by a string identifier."""

from typing import Protocol


class Identity(Protocol):
    """Expose an identifier whose format and uniqueness scope belong to the model.

    @spec The same domain identity yields the same identifier, independent of descriptive metadata.
    @rule ClientManager.get uses ClientProvider.client_key for runtime reuse.
    """

    def id(self) -> str: ...
