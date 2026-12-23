# Copyright 2026 Permit.io, Ltd.

"""Exercise the OPAL fetch lifecycle with the PostgreSQL wire boundary replaced."""

from asyncio import CancelledError
from unittest.mock import AsyncMock, MagicMock

import asyncpg
import pytest
from opal_common.fetcher.events import FetchEvent
from pydantic import ValidationError

from opal_fetcher_postgres.provider import (
    PostgresConnectionParams,
    PostgresFetcherConfig,
    PostgresFetchEvent,
    PostgresFetchProvider,
)

URL = "postgresql://reader@db.local/example"
QUERY = "SELECT id, name FROM cities"
CITY = {"id": 1, "name": "London"}


@pytest.fixture
def anyio_backend() -> str:
    """Run asyncpg tests on its native event loop."""
    return "asyncio"


@pytest.fixture
def connect(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    """Provide a database connection without opening a socket."""
    connection = MagicMock(spec=asyncpg.Connection)
    mock = AsyncMock(return_value=connection)
    monkeypatch.setattr(asyncpg, "connect", mock)
    return mock


def test_no_credentials_in_representations() -> None:
    """Human-readable representations must not contain query or connection secrets."""
    marker = "example-only"
    params = PostgresConnectionParams(password=marker)
    config = PostgresFetcherConfig(query=f"SELECT '{marker}'", connection_params=params)
    event = PostgresFetchEvent(url=f"{URL}?password={marker}", config=config)

    for model in (params, config, event):
        assert marker not in repr(model)
        assert marker not in str(model)


@pytest.mark.parametrize("config", [None, {}, {"query": ""}])
def test_missing_query(config: dict[str, object] | None) -> None:
    """Reject incomplete OPAL events before trying to connect."""
    event = FetchEvent(fetcher="PostgresFetchProvider", url=URL, config=config)
    with pytest.raises(ValidationError, match=r"config|query"):
        PostgresFetchProvider(event)


@pytest.mark.anyio
async def test_opal_event(connect: AsyncMock) -> None:
    """OPAL passes a generic event with untyped configuration to the provider."""
    event = FetchEvent(
        fetcher="PostgresFetchProvider",
        url=URL,
        config={"query": QUERY, "connection_params": {"user": "reader", "port": 5432}},
    )
    connection = connect.return_value
    connection.fetch.return_value = [CITY]

    async with PostgresFetchProvider(event) as provider:
        assert await provider.process(await provider.fetch()) == [CITY]

    connect.assert_awaited_once_with(URL, user="reader", port=5432)
    connection.transaction.assert_called_once_with(readonly=True)
    transaction = connection.transaction.return_value
    transaction.__aenter__.assert_awaited_once()
    transaction.__aexit__.assert_awaited_once()
    assert transaction.__aexit__.await_args.args[-3:] == (None, None, None)
    connection.fetch.assert_awaited_once_with(QUERY)
    connection.close.assert_awaited_once()


@pytest.mark.anyio
@pytest.mark.parametrize(("row", "expected"), [(None, {}), (CITY, CITY)])
async def test_single_row(
    connect: AsyncMock,
    row: dict[str, object] | None,
    expected: dict[str, object],
) -> None:
    """A query for one row returns an object even if the database found nothing."""
    config = PostgresFetcherConfig(query=QUERY, fetch_one=True)
    connect.return_value.fetchrow.return_value = row
    async with PostgresFetchProvider(PostgresFetchEvent(url=URL, config=config)) as provider:
        assert await provider.process(await provider.fetch()) == expected
    connect.assert_awaited_once_with(URL)
    connect.return_value.fetchrow.assert_awaited_once_with(QUERY)


@pytest.mark.anyio
async def test_keyed_rows(connect: AsyncMock) -> None:
    """The configured column becomes the key for each returned row."""
    config = PostgresFetcherConfig(query=QUERY, fetch_key="id")
    connect.return_value.fetch.return_value = [CITY]
    async with PostgresFetchProvider(PostgresFetchEvent(url=URL, config=config)) as provider:
        assert await provider.process(await provider.fetch()) == {1: CITY}


@pytest.mark.anyio
@pytest.mark.parametrize("error_type", [asyncpg.DataError, CancelledError])
async def test_query_failure(connect: AsyncMock, error_type: type[BaseException]) -> None:
    """Pass query errors to the transaction for rollback and close the connection."""
    config = PostgresFetcherConfig(query=QUERY)
    connection = connect.return_value
    error = error_type("query interrupted")
    connection.fetch.side_effect = error
    with pytest.raises(error_type, match="query interrupted"):
        async with PostgresFetchProvider(PostgresFetchEvent(url=URL, config=config)) as provider:
            await provider.fetch()
    connection.fetch.assert_awaited_once()
    assert connection.transaction.return_value.__aexit__.await_args.args[-2] is error
    connection.close.assert_awaited_once()


@pytest.mark.anyio
@pytest.mark.parametrize("phase", ["__aenter__", "__aexit__"])
async def test_transaction_failure(connect: AsyncMock, phase: str) -> None:
    """Close the connection even when opening or ending a transaction fails."""
    config = PostgresFetcherConfig(query=QUERY)
    connection = connect.return_value
    transaction = connection.transaction.return_value
    getattr(transaction, phase).side_effect = ConnectionError("connection lost")
    with pytest.raises(ConnectionError, match="connection lost"):
        async with PostgresFetchProvider(PostgresFetchEvent(url=URL, config=config)):
            pass
    connection.close.assert_awaited_once()


@pytest.mark.anyio
async def test_fetch_outside_context() -> None:
    """A missing transaction is a usage error, never a reason to retry."""
    event = PostgresFetchEvent(url=URL, config=PostgresFetcherConfig(query=QUERY))
    with pytest.raises(RuntimeError, match="async with"):
        await PostgresFetchProvider(event).fetch()


@pytest.mark.anyio
async def test_connection_failure(connect: AsyncMock) -> None:
    """Surface a refused connection without opening a transaction."""
    event = PostgresFetchEvent(url=URL, config=PostgresFetcherConfig(query=QUERY))
    connect.side_effect = ConnectionRefusedError("refused")
    with pytest.raises(ConnectionRefusedError, match="refused"):
        async with PostgresFetchProvider(event):
            pass
    connect.return_value.transaction.assert_not_called()


@pytest.mark.anyio
async def test_nested_use(connect: AsyncMock) -> None:
    """Entering the same provider twice must not orphan the first connection."""
    event = PostgresFetchEvent(url=URL, config=PostgresFetcherConfig(query=QUERY))
    async with PostgresFetchProvider(event) as provider:
        with pytest.raises(RuntimeError, match="open transaction"):
            async with provider:
                pass
    connect.assert_awaited_once()
    connect.return_value.close.assert_awaited_once()
