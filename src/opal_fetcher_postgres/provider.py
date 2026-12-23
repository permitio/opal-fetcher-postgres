# Copyright 2026 Permit.io, Ltd.

"""Fetch PostgreSQL records for OPAL in a read-only transaction."""

import json
from contextlib import AsyncExitStack
from types import TracebackType  # noqa: TC003  # OPAL inspects signatures at runtime.
from typing import ClassVar, Self, cast, override

import asyncpg
from opal_common.fetcher.events import FetcherConfig, FetchEvent
from opal_common.fetcher.fetch_provider import BaseFetchProvider
from pydantic import BaseModel, ConfigDict, Field
from tenacity import retry_if_exception_type, stop_after_attempt, wait_random_exponential

type Row = dict[str, object]


class _JsonText(str):
    """Mark PostgreSQL JSON columns while preserving their exact text for fetch_key."""

    __slots__ = ()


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
    decode_json: bool = False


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
            if self._config.decode_json:
                for type_name in ("json", "jsonb"):
                    await connection.set_type_codec(
                        type_name, schema="pg_catalog", encoder=json.dumps, decoder=_JsonText
                    )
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

    def _as_row(self, record: asyncpg.Record) -> Row:
        if not self._config.decode_json:
            return dict(record)
        return {
            name: json.loads(value) if isinstance(value, _JsonText) else value
            for name, value in record.items()
        }

    @override
    async def _process_(self, data: list[asyncpg.Record]) -> list[Row] | Row | dict[object, Row]:
        config = self._config
        if config.fetch_one:
            return self._as_row(data[0]) if data else {}
        if config.fetch_key is not None:
            indexed: dict[object, Row] = {}
            for record in data:
                key = record[config.fetch_key]
                indexed[str(key) if isinstance(key, _JsonText) else key] = self._as_row(record)
            return indexed
        return [self._as_row(record) for record in data]
