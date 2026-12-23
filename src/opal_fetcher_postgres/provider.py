# Copyright 2026 Permit.io, Ltd.

"""Fetch PostgreSQL records for OPAL in a read-only transaction."""

from contextlib import AsyncExitStack
from types import TracebackType  # noqa: TC003  # OPAL inspects signatures at runtime.
from typing import ClassVar, Self, cast, override

import asyncpg
from opal_common.fetcher.events import FetcherConfig, FetchEvent
from opal_common.fetcher.fetch_provider import BaseFetchProvider
from pydantic import BaseModel, ConfigDict, Field
from tenacity import retry_if_exception_type, stop_after_attempt, wait_random_exponential

type Row = dict[str, object]


class PostgresConnectionParams(BaseModel):
    """Optional overrides for the PostgreSQL connection URL."""

    model_config = ConfigDict(hide_input_in_errors=True)

    database: str | None = None
    user: str | None = None
    password: str | None = Field(default=None, repr=False)
    host: str | None = None
    port: str | int | None = None


class PostgresFetcherConfig(FetcherConfig):
    """Specify a query and optionally return one row or index rows by a column."""

    fetcher: str | None = "PostgresFetchProvider"
    connection_params: PostgresConnectionParams | None = Field(default=None, repr=False)
    query: str = Field(min_length=1, repr=False)
    fetch_one: bool = False
    fetch_key: str | None = None


class PostgresFetchEvent(FetchEvent):
    """An OPAL event with a validated PostgreSQL query."""

    fetcher: str = "PostgresFetchProvider"
    url: str = Field(repr=False)
    # OPAL expects each provider to replace the generic dictionary with a validated model.
    config: PostgresFetcherConfig  # ty: ignore[incompatible-attribute-override]


class PostgresFetchProvider(BaseFetchProvider):
    """Fetch JSON-compatible data for an OPAL policy store."""

    RETRY_CONFIG: ClassVar = {
        "wait": wait_random_exponential(),
        "stop": stop_after_attempt(10),
        # PostgreSQL rejects subsequent queries once a statement aborts the transaction.
        "retry": retry_if_exception_type((TimeoutError, ConnectionError)),
        "reraise": True,
    }

    def __init__(self, event: FetchEvent) -> None:
        """Validate the OPAL configuration before opening a database connection."""
        super().__init__(event, retry_config=self.RETRY_CONFIG)
        self._config = cast("PostgresFetchEvent", self._event).config
        self._connection: asyncpg.Connection | None = None
        self._resources = AsyncExitStack()

    @override
    def parse_event(self, event: FetchEvent) -> PostgresFetchEvent:
        """Validate the generic OPAL event and retain its connection overrides."""
        return PostgresFetchEvent.model_validate(dict(event))

    @override
    async def __aenter__(self) -> Self:
        """Start a read-only transaction, closing the connection if startup fails."""
        if self._connection is not None:
            message = "PostgresFetchProvider already has an open transaction"
            raise RuntimeError(message)
        params = self._config.connection_params
        overrides = params.model_dump(exclude_none=True) if params else {}
        async with AsyncExitStack() as resources:
            connection = await asyncpg.connect(self._event.url, **overrides)
            resources.push_async_callback(connection.close)
            await resources.enter_async_context(connection.transaction(readonly=True))
            self._resources = resources.pop_all()
            self._connection = connection
        return self

    @override
    async def __aexit__(
        self,
        exc_type: type[BaseException] | None = None,
        exc_val: BaseException | None = None,
        tb: TracebackType | None = None,
    ) -> None:
        """Commit or roll back, then close the connection even if cleanup fails."""
        self._connection = None
        await self._resources.__aexit__(exc_type, exc_val, tb)

    @override
    async def _fetch_(self) -> list[asyncpg.Record]:
        if self._connection is None:
            message = "Use PostgresFetchProvider in an async with block before fetching"
            raise RuntimeError(message)
        config = self._config
        if config.fetch_one:
            row = await self._connection.fetchrow(config.query)
            return [] if row is None else [row]
        # asyncpg does not annotate the result of Connection.fetch.
        return cast("list[asyncpg.Record]", await self._connection.fetch(config.query))

    @override
    async def _process_(self, data: list[asyncpg.Record]) -> list[Row] | Row | dict[object, Row]:
        config = self._config
        if config.fetch_one:
            result: Row = dict(data[0]) if data else {}
            return result
        if config.fetch_key is not None:
            return {row[config.fetch_key]: dict(row) for row in data}
        return [dict(row) for row in data]
