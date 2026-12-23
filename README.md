# OPAL Fetcher for PostgreSQL

This [OPAL fetch provider][providers] runs a PostgreSQL query in a read-only transaction and
sends the resulting rows to the policy store. The local example loads 30 cities into Open Policy
Agent (OPA).

## Run the example

From a checkout of this repository, start Docker Compose and wait for PostgreSQL to load the
fixtures. The first run can take a few minutes. Once the client has synchronized, inspect the data.

```sh
docker compose up --build -d --wait
curl --fail http://127.0.0.1:8181/v1/data/cities
```

The response has a `result` array with 30 entries. Check `docker compose logs opal_client`
if the array is missing. Use `docker compose down --volumes` to remove the demo and its data.

The [Compose file](docker-compose.yml) binds ports to localhost and uses disposable credentials
with OPAL authentication disabled. Use this setup only for local testing. The client connects
to PostgreSQL as `city_reader`, which can only read the `city` table in the example schema.

## Install and test from source

This checkout requires Python 3.14 or newer and OPAL 0.10.0 or newer. Upgrade the OPAL server
and client together before moving from the 0.9 series. With [uv](https://docs.astral.sh/uv/)
installed, run these commands from the repository root.

```sh
uv sync --locked
uv run --locked pytest -q
```

To build a client image with this provider, use the [Dockerfile](Dockerfile) in this checkout.

```sh
docker build -t opal-client-postgres .
```

## Configure OPAL

Set this environment variable on the OPAL client to load both the built-in providers and the
PostgreSQL provider.

```sh
OPAL_FETCH_PROVIDER_MODULES=opal_common.fetcher.providers,opal_fetcher_postgres.provider
```

Set `OPAL_DATA_CONFIG_SOURCES` on the OPAL server. The following entry reads the demo table.
You can also pass the entry in a data update through the OPAL publish API.

```json
{
  "config": {
    "entries": [
      {
        "url": "postgresql://city_reader@example_db:5432/postgres",
        "config": {
          "fetcher": "PostgresFetchProvider",
          "query": "SELECT * FROM city"
        },
        "topics": ["policy_data"],
        "dst_path": "cities"
      }
    ]
  }
}
```

The provider returns an array of rows by default. Use `fetch_key` with a unique, non-null column
such as `city_id` to index the rows by that column. Set `fetch_one` to `true` for the first row
or an empty object when the query matches no rows. Select values that can be encoded as JSON.

Use a dedicated database role with access only to the data the policy needs. The demo supplies
the password through `PGPASSWORD` on the client. Keep credentials out of URLs and messages.
The optional `connection_params` object can override connection details such as the database,
user or host. Restrict who can publish updates because each entry specifies the destination
database and SQL to run.

## Decode PostgreSQL JSON

By default, `json` and `jsonb` columns reach the policy as strings. To use nested fields
directly, set `decode_json` to `true` in the data source entry's `config`. For example,
replace the demo entry's `config` with this object.

```json
{
  "fetcher": "PostgresFetchProvider",
  "query": "SELECT json_build_object('name', city_name) AS city FROM city WHERE city_id = 1",
  "fetch_one": true,
  "decode_json": true
}
```

The result is `{"city": {"name": "City 1"}}`. The provider decodes objects, arrays, numbers,
booleans, strings and nulls. A `text` column stays a string even if it contains JSON.

The provider returns `None` for both JSON `null` and SQL `NULL`. By default, OPAL 0.10.0
omits fields with null values when writing to OPA. To keep these fields, set
`OPAL_POLICY_STORE_KEEP_NULLS=true` on the OPAL client. This setting affects all data sources
on that client.

If `fetch_key` names a `json` or `jsonb` column, the outer key keeps the text PostgreSQL
returned. The same field inside the row holds the decoded value. This preserves existing
lookups even when the field contains an object or array.

See the [provider code](src/opal_fetcher_postgres/provider.py), [OPAL project][opal],
[contributor guide](CONTRIBUTING.md) and [security policy](SECURITY.md).

[providers]: https://docs.opal.ac/tutorials/write_your_own_fetch_provider/
[opal]: https://github.com/permitio/opal
