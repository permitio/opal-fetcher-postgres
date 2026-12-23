ARG OPAL_CLIENT_SHA256=7d3f9db964c65d2f98ee4c4feb4a4ccf71db053a57345273500ca0254fbaa90e
FROM permitio/opal-client:0.10.0@sha256:${OPAL_CLIENT_SHA256}

# The OPAL image already provides asyncpg and the provider's other runtime dependencies.
COPY src/opal_fetcher_postgres/*.py /opal/opal_fetcher_postgres/
RUN python -c "from opal_fetcher_postgres.provider import PostgresFetchProvider"
