# Working on the PostgreSQL fetcher

Use the [contributor setup](CONTRIBUTING.md). Run checks from the repository root.

```sh
uv run --locked ruff check
uv run --locked ruff format --check
uv run --locked ty check
uv run --locked pytest -q
uv build --no-sources
uv run --locked prek run --all-files
```

Keep the read-only transaction and close the connection even when a query fails. Test changes
to the shape of returned data with an empty result and multiple rows. Use synthetic data and
keep credentials, database URLs and query results out of logs. Check the Compose example when
changing OPAL versions. Commit lockfile updates together with dependency changes.
