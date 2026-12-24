# Deployment

The stack runs on a shared server behind a reverse proxy (Traefik), with Cloudflare in front.
The server side and the rules a project has to follow are described in the
[deploy contract](https://github.com/fixwell-demo/infra/blob/main/docs/deploying-a-project.md).

## What is deployed

`deploy/compose.yml` defines five services:

| Service      | Purpose                                                                 |
| ------------ | ----------------------------------------------------------------------- |
| `automation` | n8n, built from `deploy/Dockerfile` with the workflows inside the image |
| `postgres`   | the database, reachable only by the other services                      |
| `db-init`    | runs at every start and exits: creates the `n8n` role and database      |
| `runners`    | runs the code of Code nodes                                             |
| `egress`     | the mock server, run from the same image as `automation`                |

Only paths under `https://flows.fixwelldemo.com/webhook/` are routed to n8n, limited per
visitor to 5 requests a second with bursts of 20. The editor, `/rest`, `/api`, `/webhook-test/`
and `/form` are not routed. The bare `/webhook/` path matches no webhook;
`N8N_ADDITIONAL_NON_UI_ROUTES` makes n8n answer it with 404 where it would otherwise serve the
editor page.

The proxy's network is shared with other projects on the server, so their containers can reach
n8n's port and the task broker port directly. Both require a login or a token, apart from the
webhooks, the health check and whatever else n8n serves without one.

At every start the `automation` container creates the n8n credentials from its environment,
imports the workflows in its image and publishes them, and only then starts n8n. The credentials
are encrypted with `N8N_ENCRYPTION_KEY` itself: the data key that n8n 3.7.6 otherwise uses does
not exist before the server has started once, so `deploy/start.sh` turns key rotation off for
that one command. A workflow edited in the deployed editor is overwritten at the next
start.

Removing a workflow file from the repository does not retire the workflow in production: the
import only adds and publishes. Unpublish or archive it in the editor as well.

## What is real and what is a mock in the deployment

Real: the webhook, the signature check, validation, masking, redaction, the retries and the
failure handling.

Mocked: the Claude API, HubSpot, Slack and the operations app are answered by the bundled mock
server (`egress`) on the project's private network, with fixed answers. No real account is
connected, and the workflow sends nothing beyond that server, so no inquiry leaves the machine.
The mock keeps the last 200 requests it received in memory, including their headers, and is not
reachable from outside the project's network.

When real accounts exist, `egress` has to be replaced by a forwarding proxy with the same name.

## Images

The n8n, runners and Postgres images are pinned by digest in `compose.yml`,
`deploy/compose.yml` and `deploy/Dockerfile`. A bump has to change all the places that name the
image together; `tests/unit/image-pins.test.ts` fails otherwise.
Dependabot opens one pull request per file, so each of them fails that test on its own:
combine them into one branch by hand before merging.

## How a deploy happens

A push to `main` runs CI. When all test jobs pass:

1. CI builds the image and pushes it to `ghcr.io/fixwell-demo/automation`, tagged with the
   commit SHA. The package has to be public, so that the server can pull it without
   credentials. The first push may create it as private: the deploy then fails at the pull
   step until the package is made public.
2. The deploy job hands `deploy/compose.yml` to the server.
3. The server checks the file against its policy, pulls the images, starts the services and
   waits for their health checks. If they do not become healthy, it puts the previous version
   back and the job fails. It does not undo changes made to the data volumes.
4. The job then checks that the health webhook answers, that an unsigned request to
   `/webhook/inquiry` is refused with 401 and `{"error":"invalid_signature"}`, and that the
   editor is not served. This shows that both workflows are published and that the signature
   check answers. It does not send a signed inquiry.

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
| `INBOUND_HMAC_SECRET`              | signs inquiries from the website    | `openssl rand -hex 32` |
| `OPS_APP_HMAC_SECRET`              | signs events to the operations app  | `openssl rand -hex 32` |
| `ANTHROPIC_API_KEY`                | key for the Claude API              | a made-up value        |
| `HUBSPOT_ACCESS_TOKEN`             | token of a HubSpot private app      | a made-up value        |
| `SLACK_BOT_TOKEN`                  | token of the Slack bot              | a made-up value        |

All eleven are required: the `automation` container names the missing ones and does not start.

`INBOUND_HMAC_SECRET` is a long random value shared only with the website, and
`OPS_APP_HMAC_SECRET` one shared only with the operations app. While the mock server stands in
for the real services, `ANTHROPIC_API_KEY`, `HUBSPOT_ACCESS_TOKEN` and `SLACK_BOT_TOKEN` must be
made-up values: the mock records the headers it receives.

`npm run owner:hash` prints the whole `N8N_INSTANCE_OWNER_PASSWORD_HASH=` line. Copy it with its
single quotes: the hash contains `$`, which Compose would otherwise substitute.

A changed `DB_POSTGRESDB_PASSWORD` is applied at the next deploy. `N8N_ENCRYPTION_KEY` and
`POSTGRES_PASSWORD` must be settled before the first deploy, because even a failed first deploy
keeps its volumes:

- `POSTGRES_PASSWORD` is applied only when the database volume is first created. Changing it
  later makes the deploy fail.
- `N8N_ENCRYPTION_KEY` is also stored in the `n8n-data` volume. With a different key n8n
  refuses to start and the deploy fails, and credentials stored under the old key cannot be
  read.

## Testing the deployment locally

```sh
npm ci
npm run deploy:smoke
```

It needs Docker with Compose. It builds the image and starts `deploy/compose.yml` with generated
secrets and a network of its own. It waits for both webhooks, sends one signed inquiry and checks
that the mock server received the Claude, HubSpot contact, HubSpot deal, Slack and operations app
requests. It also checks the database role, the container users, that no port is published and
that `egress` is not on the proxy's network. Then it starts the stack a second time, restarts n8n,
and removes everything again. Set `KEEP_IMAGE=1` to keep the built image.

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
