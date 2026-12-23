# Changelog

## Unreleased

- Set `decode_json` per data source to decode PostgreSQL `json` and `jsonb` columns.
  The default remains text. Thanks to [@rossmerr-technis](https://github.com/rossmerr-technis)
  for the [original JSON decoder](https://github.com/permitio/opal-fetcher-postgres/pull/18).
- Upgrade to Python 3.14 or later, OPAL 0.10.0 or later and Pydantic 2. Earlier OPAL versions
  constrain Starlette and ddtrace to releases with known vulnerabilities.
- Run the PostgreSQL fetch in a read-only transaction and clean up the connection on errors.
- Bind the Compose example to localhost and limit the sample database role to reading cities.
  Start with a fresh demo database to load the role. Back up any data you need before replacing
  an existing demo volume.
