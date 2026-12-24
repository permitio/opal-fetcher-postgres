# Contributing

Include the Python, OPAL and PostgreSQL versions and a small example with synthetic data
in bug reports. Follow the [code of conduct](CODE_OF_CONDUCT.md) and report vulnerabilities
[privately](SECURITY.md).

## Local checks

Use Python 3.14 or newer and the uv version required by [pyproject.toml](pyproject.toml).
From the repository root, install the locked dependencies and Git hooks, then run the checks.

```sh
uv sync --locked
uv run --locked prek install
uv run --locked prek run --all-files
uv run --locked pytest -q
uv build --no-sources
```

When changing the provider or container setup, run the [Compose example](README.md#run-the-example)
and verify the data in OPA. The example uses a local database with synthetic data.

For workflow changes, use the Node.js and pnpm versions in [package.json][tools].
The tests also use Git, Bash and jq.

```sh
pnpm audit --audit-level=moderate
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
pnpm run test
```

### Slack messages

The [`slack-notify`][slack-notify] action posts a failed CI run on `master` to the R&D channel
and the weekly security scan to the security channel. A clean scan posts nothing. To change a
message, edit the `config` of its step in `ci.yml` or `security.yml`. The action's README lists
the keys.

To try a message, set `dry-run: true` on the step. The action then posts nothing, fails if the
configuration is wrong, and sets the message as its output `payload`. Both jobs run only on
`master`, so also change their `if` on a test branch. Run logs are public. Do not print the
message of the security scan.

## Releases

Maintainers update the version in `pyproject.toml`, run the checks above and inspect the wheel
and source archive in `dist/` before publishing to [PyPI][pypi]. Publication is a separate
maintainer operation. Merging a pull request does not publish a release.

[tools]: package.json
[slack-notify]: https://github.com/permitio/actions/tree/main/slack-notify
[pypi]: https://pypi.org/project/opal-fetcher-postgres/
