# n8n for Fly.io: the pinned upstream image plus this repo's bootstrap, migrations and workflow JSON.
# `bootstrap` (the Fly release command) runs n8n/bootstrap/bootstrap.sh; anything else starts n8n as usual.
FROM n8nio/n8n:2.49.8@sha256:9a83f64039070a846723cdf7d95b85db9ad1e6fadb38cad1ca12eceb04e04f33
COPY n8n/bootstrap /bootstrap
COPY db /db
COPY workflows /workflows
COPY deploy/n8n-entrypoint.sh /n8n-entrypoint.sh
ENTRYPOINT ["tini", "--", "sh", "/n8n-entrypoint.sh"]
