# Copyright 2026 Permit.io, Ltd.

"""Exercise the OPAL fetch lifecycle with the PostgreSQL wire boundary replaced."""

from asyncio import CancelledError
from typing import TYPE_CHECKING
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

if TYPE_CHECKING:
    from collections.abc import Callable

URL = "postgresql://reader@db.local/example"
QUERY = "SELECT id, name FROM cities"
CITY = {"id": 1, "name": "London"}
RULE = '{"allow":false, "limit": 2}'
ROLES = '["reader", "writer"]'
RAW_ROWS = [
    {"id": 1, "rule": RULE, "roles": ROLES, "text": RULE},
    {"id": 2, "rule": "false", "roles": "null", "text": None},
]
DECODED_ROWS = [
    {"id": 1, "rule": {"allow": False, "limit": 2}, "roles": ["reader", "writer"], "text": RULE},
    {"id": 2, "rule": False, "roles": None, "text": None},
]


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
@pytest.mark.parametrize(
    ("options", "expected"),
    [
        ({}, RAW_ROWS),
        ({"decode_json": False}, RAW_ROWS),
        ({"decode_json": True}, DECODED_ROWS),
        ({"decode_json": True, "fetch_one": True, "fetch_key": "rule"}, DECODED_ROWS[0]),
        ({"decode_json": True, "fetch_key": "id"}, {1: DECODED_ROWS[0], 2: DECODED_ROWS[1]}),
        (
            {"decode_json": True, "fetch_key": "rule"},
            {RULE: DECODED_ROWS[0], "false": DECODED_ROWS[1]},
        ),
        (
            {"decode_json": True, "fetch_key": "roles"},
            {ROLES: DECODED_ROWS[0], "null": DECODED_ROWS[1]},
        ),
    ],
    ids=["default", "disabled", "list", "fetch-one", "integer-key", "json-key", "jsonb-key"],
)
async def test_json_results(
    connect: AsyncMock, options: dict[str, object], expected: object
) -> None:
    """Decode only PostgreSQL JSON types, preserving the database text as lookup keys."""
    decoders: dict[str, Callable[[str], object]] = {"json": str, "jsonb": str}

    def register(typename: str, *, decoder: Callable[[str], object], **kwargs: object) -> None:
        if kwargs.get("schema") == "pg_catalog":
            decoders[typename] = decoder

    connection = connect.return_value
    connection.set_type_codec.side_effect = register
    event = FetchEvent(
        fetcher="PostgresFetchProvider",
        url=URL,
        config={"query": "SELECT id, rule, roles, text FROM grants", **options},
    )
    async with PostgresFetchProvider(event) as provider:
        as_json = decoders["json"]
        as_jsonb = decoders["jsonb"]
        rows = [
            {"id": 1, "rule": as_json(RULE), "roles": as_jsonb(ROLES), "text": RULE},
            {"id": 2, "rule": as_json("false"), "roles": as_jsonb("null"), "text": None},
        ]
        connection.fetch.return_value = rows
        connection.fetchrow.return_value = rows[0]
        assert await provider.process(await provider.fetch()) == expected


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("options", "expected"),
    [({}, []), ({"fetch_one": True}, {}), ({"fetch_key": "id"}, {})],
)
async def test_empty_json_results(
    connect: AsyncMock, options: dict[str, object], expected: object
) -> None:
    """Keep the empty result of each mode when decoding JSON."""
    event = FetchEvent(
        fetcher="PostgresFetchProvider",
        url=URL,
        config={"query": QUERY, "decode_json": True, **options},
    )
    connect.return_value.fetch.return_value = []
    connect.return_value.fetchrow.return_value = None
    async with PostgresFetchProvider(event) as provider:
        assert await provider.process(await provider.fetch()) == expected


@pytest.mark.anyio
async def test_json_setup_failure(connect: AsyncMock) -> None:
    """Release the connection if PostgreSQL rejects a codec."""
    event = FetchEvent(
        fetcher="PostgresFetchProvider",
        url=URL,
        config={"query": QUERY, "decode_json": True},
    )
    connection = connect.return_value
    connection.set_type_codec.side_effect = asyncpg.DataError("invalid codec")
    with pytest.raises(asyncpg.DataError, match="invalid codec"):
        async with PostgresFetchProvider(event):
            pass
    connection.close.assert_awaited_once()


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
