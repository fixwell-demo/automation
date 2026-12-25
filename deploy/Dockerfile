# The deployed n8n: the stock image plus the workflows, the database migrations and an entrypoint
# that migrates, creates the credentials, then imports and publishes the workflows. It also carries
# the forwarding proxy and the mock server, which deploy/compose.yml runs from the same image. Built
# from the repository root. The base must match compose.yml; the proxy and the mock need a Node that
# runs TypeScript as it is (22.18 or newer).
FROM n8nio/n8n:3.7.6@sha256:159f0a34add1ebc16dfc788997f2c2d7efafc505527ce735564245520df7d7b4

LABEL org.opencontainers.image.source=https://github.com/fixwell-demo/automation

COPY --chmod=755 deploy/start.sh scripts/lib/workflow-ids.sh \
  scripts/n8n/build-credentials.cjs scripts/n8n/import-credentials-inner.sh \
  scripts/n8n/migrate.cjs scripts/n8n/reset.cjs scripts/n8n/settings.cjs /fixwell/
COPY --chmod=755 db/migrations/*.sql /db/migrations/
COPY --chmod=755 db/fixtures/*.json /db/fixtures/
COPY --chmod=755 mocks/src/*.ts /fixwell/mock/
COPY --chmod=755 egress/src/*.ts /fixwell/egress/
COPY workflows/*.json /workflows/

USER node
ENTRYPOINT ["tini", "--", "/fixwell/start.sh"]
