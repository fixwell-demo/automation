# Deployment

The stack runs on a shared server behind a reverse proxy (Traefik), with Cloudflare in front.
The server side and the rules a project has to follow are described in the
[deploy contract](https://github.com/fixwell-demo/infra/blob/main/docs/deploying-a-project.md).

## What is deployed

`deploy/compose.yml` defines four services:

| Service      | Purpose                                                                 |
| ------------ | ----------------------------------------------------------------------- |
| `automation` | n8n, built from `deploy/Dockerfile` with the workflows inside the image |
| `postgres`   | the database, reachable only by the other services                      |
| `db-init`    | runs at every start and exits: creates the `n8n` role and database      |
| `runners`    | runs the code of Code nodes                                             |

Only production webhooks are public, under `https://flows.fixwelldemo.com/webhook/`, limited
per visitor to 5 requests a second with bursts of 20. The editor, `/rest`, `/api`,
`/webhook-test/` and `/form` are not routed.

At every start the `automation` container imports the workflows in its image and publishes them,
and only then starts n8n. A workflow edited in the deployed editor is overwritten at the next
start.

## How a deploy happens

A push to `main` runs CI. When all test jobs pass:

1. CI builds the image and pushes it to `ghcr.io/fixwell-demo/automation`, tagged with the
   commit SHA. The package has to be public, so that the server can pull it without
   credentials.
2. The deploy job hands `deploy/compose.yml` to the server.
3. The server checks the file against its policy, pulls the images, starts the services and
   waits for their health checks. If they do not become healthy, it puts the previous version
   back and the job fails. It does not undo changes made to the data volumes.
4. The job then checks that the health webhook answers and that the editor is not served.

## Variables on the server

The server keeps them in the `.env` file of the project. A change takes effect at the next
deploy.

| Variable                           | What it is                          | How to generate it     |
| ---------------------------------- | ----------------------------------- | ---------------------- |
| `POSTGRES_PASSWORD`                | password of the Postgres superuser  | `openssl rand -hex 24` |
| `DB_POSTGRESDB_PASSWORD`           | password of the `n8n` database role | `openssl rand -hex 24` |
| `N8N_ENCRYPTION_KEY`               | encrypts the credentials n8n stores | `openssl rand -hex 24` |
| `N8N_RUNNERS_AUTH_TOKEN`           | shared by n8n and the task runners  | `openssl rand -hex 24` |
| `N8N_INSTANCE_OWNER_EMAIL`         | login of the owner account          | an email address       |
| `N8N_INSTANCE_OWNER_PASSWORD_HASH` | bcrypt hash of the owner password   | `npm run owner:hash`   |

`npm run owner:hash` prints the whole `N8N_INSTANCE_OWNER_PASSWORD_HASH=` line. Copy it with its
single quotes: the hash contains `$`, which Compose would otherwise substitute.

`POSTGRES_PASSWORD` is applied only when the database volume is first created, so changing it
later makes the deploy fail. A changed `DB_POSTGRESDB_PASSWORD` is applied at the next deploy.
Keep `N8N_ENCRYPTION_KEY` unchanged: stored credentials cannot be read with another key.

## Testing the deployment locally

```sh
npm ci
npm run deploy:smoke
```

It needs Docker with Compose. It builds the image and starts `deploy/compose.yml` with generated
secrets and a network of its own, checks the health webhook, the database role, the container
users and that no port is published, starts the stack a second time, restarts n8n, and removes
everything again. Set `KEEP_IMAGE=1` to keep the built image.

## Reaching the editor

The editor is not reachable from the internet. The owner can reach it through an SSH tunnel
with administrator access to the server: look up the address of the `automation` container
there, then forward a local port to port 5678 of that address.

```sh
ssh -L 5678:<container address>:5678 <administrator>@<server>
```

Then open `http://localhost:5678`. The session cookie is marked secure, so use a browser that
accepts such cookies on `localhost`, for example Chrome or Firefox. The address of the
container can change at a deploy.

## Nightly reset

The server can run a `reset` service every night. There is none yet, because the stack holds no
application data to restore.
