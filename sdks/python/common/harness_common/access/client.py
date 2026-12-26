"""Execution-scoped, asynchronous client ownership.

ClientProvider keys describe configuration, not object identity. Consumers receive a
_ClientBorrower; only the root execution owns and disposes the ClientManager.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Protocol, TypeVar, cast


class Client(Protocol):
    """Lifecycle shared by protocol clients and resource-owning transports."""

    async def initialize(self) -> None: ...
    async def dispose(self) -> None: ...


C = TypeVar("C", bound=Client, covariant=True)


class ClientProvider(Protocol[C]):
    """Keyed client construction, independent of data or environment semantics.

    @spec Both environment and data clients share lifecycle ownership.
    @rule Within one ClientManager, equal client_key values promise interchangeable clients.
    Include implementation, target, credentials, transport and capacity policy in the key.
    Construction is pure; initialize owns I/O, and the root owns disposal.
    """

    @property
    def client_key(self) -> str: ...
    def create_client(self, clients: _ClientBorrower) -> C: ...


class _ClientBorrower(Protocol):
    async def get(self, provider: ClientProvider[C]) -> C: ...


def client_key(protocol: str, configuration: object) -> str:
    """Hash JSON-compatible configuration, including credentials, without exposing it."""
    canonical = json.dumps(
        configuration, sort_keys=True, separators=(",", ":"), allow_nan=False
    )
    return protocol + ":" + hashlib.sha256(canonical.encode()).hexdigest()


class ClientManager:
    """Share initialized clients within one event loop and close them at root exit.

    Initialize dependencies through the supplied borrower before publishing a
    client as ready. Reverse readiness order then closes consumers first.
    Join all command work before leaving the root context: borrowed clients are
    invalid after disposal. Managers cannot be reopened or shared across loops.
    """

    def __init__(self) -> None:
        self._pending: dict[object, asyncio.Task[Client]] = {}
        self._ready: list[Client] = []
        self._disposal: asyncio.Task[None] | None = None
        self._cleanup_errors: list[BaseException] = []
        self._unclean: set[object] = set()

    async def get(self, provider: ClientProvider[C]) -> C:
        return await self._acquire(provider.client_key, provider)

    async def create(self, provider: ClientProvider[C]) -> C:
        """Create an independently disposable client borrowing root-owned dependencies.

        The instance is never cached by identity. Root disposal is an idempotent
        safety net; closing this client does not close transports borrowed via get.
        """
        return await self._acquire(object(), provider)

    async def _acquire(self, key: object, provider: ClientProvider[C]) -> C:
        if self._disposal is not None:
            raise RuntimeError("client manager is disposed")
        task = self._pending.get(key)
        if task is None:
            # Store before the task can run; factories can themselves request dependencies.
            task = asyncio.create_task(self._initialize(key, provider))
            self._pending[key] = task
            task.add_done_callback(lambda done: self._settled(key, done))
        # A cancelled consumer must not cancel initialization needed by other consumers.
        return cast(C, await asyncio.shield(task))

    def _settled(self, key: object, task: asyncio.Task[Client]) -> None:
        failed = task.cancelled() or task.exception() is not None
        if failed and key not in self._unclean and self._pending.get(key) is task:
            del self._pending[key]

    async def _initialize(
        self, key: object, provider: ClientProvider[Client]
    ) -> Client:
        client = provider.create_client(self)
        try:
            await client.initialize()
            self._ready.append(client)
            return client
        except BaseException as error:
            try:
                await client.dispose()
            except BaseException as cleanup:
                self._cleanup_errors.append(cleanup)
                self._unclean.add(key)
                raise BaseExceptionGroup(
                    "client initialization and cleanup failed", [error, cleanup]
                ) from None
            raise

    async def dispose(self) -> None:
        """Idempotent, concurrent-safe cleanup; cancellation of a waiter cannot stop it."""
        if self._disposal is None:
            self._disposal = asyncio.create_task(self._dispose())
        await asyncio.shield(self._disposal)

    async def _dispose(self) -> None:
        pending = list(self._pending.values())
        for task in pending:
            if not task.done():
                task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        self._pending.clear()
        for client in reversed(self._ready):
            try:
                await client.dispose()
            except BaseException as error:
                self._cleanup_errors.append(error)
        self._ready.clear()
        if self._cleanup_errors:
            raise BaseExceptionGroup("client cleanup failed", self._cleanup_errors)

    async def __aenter__(self) -> ClientManager:
        if self._disposal is not None:
            raise RuntimeError("client manager is disposed")
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.dispose()
