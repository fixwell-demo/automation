# The deployed n8n: the stock image plus the workflows and an entrypoint that imports and
# publishes them. Built from the repository root. The base must match compose.yml.
FROM n8nio/n8n:3.7.6@sha256:159f0a34add1ebc16dfc788997f2c2d7efafc505527ce735564245520df7d7b4

LABEL org.opencontainers.image.source=https://github.com/fixwell-demo/automation

COPY --chmod=755 deploy/start.sh scripts/lib/workflow-ids.sh /fixwell/
COPY workflows/*.json /workflows/

USER node
ENTRYPOINT ["tini", "--", "/fixwell/start.sh"]
