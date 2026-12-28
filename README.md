# Selflify

Website: https://selflify.github.io/

Filesystem-backed admin panel for managing static SPA preview environments.
Free and open source under the MIT license.

The project uses `Yarn 4` as the package manager.

## Current state

Implemented:

- Next.js App Router + TypeScript application
- Chakra UI dark admin shell
- `next-auth` credentials auth
- single source of truth in `runtime/selflify.config.json` in production and `.dev/selflify.config.json` in the fixture stack
- setup/login flow plus a combined `Sites` overview instead of separate dashboard + sites lists
- site details and global settings screens
- generated `runtime/Caddyfile` with zero-downtime reload hooks
- Cloudflare or external DNS, ACME-DNS and per-site preview URL formats
- config operations with revision checks, backups and rollback hooks
- cleanup script for stale preview deploys and orphaned site directories
- scheduled cleanup worker in `docker-compose`
- production `docker-compose.yml`
- development `docker-compose.dev.yml`
- dev fixture deploy directories in `.dev/var-www`
- HTTPS static build uploads with site-scoped deploy tokens and a separate upload service
- `@selflify/selflify-cli` package source under `packages/selflify-cli`
- application source under `src/`

## Tooling

Useful local commands:

```bash
yarn lint
yarn lint:fix
yarn format
yarn format:check
yarn test:run
yarn test:coverage
yarn bootstrap:bundle
```

## Local development

1. Install dependencies:

```bash
yarn install
```

2. Ensure `AUTH_SECRET` is set in `.env` or export it in your shell.

3. Seed local dev runtime files once:

```bash
yarn dev:prepare
```

4. Start the app:

```bash
yarn dev --hostname 127.0.0.1 --port 3100
```

The application will read `runtime/selflify.config.json` by default.
For the full local fixture stack, `docker-compose.dev.yml` points the app to `.dev/selflify.config.json` instead.
The base preview root comes from the active config file and defaults to `/var/www`.
If no admin account is configured yet, the app will redirect to `/setup`.

Useful optional overrides:

```bash
SELFLIFY_CADDY_CONFIG_PATH=./.dev/Caddyfile
SELFLIFY_CADDY_ADMIN_ADDRESS=http://caddy:2019
SELFLIFY_CADDY_CONTAINER=selflify-dev-caddy
SELFLIFY_BACKUP_ROOT=./.selflify/backups
SELFLIFY_BACKUP_KEEP=20
SELFLIFY_MOCK_CLOUDFLARE=1
SELFLIFY_SKIP_CADDY_RELOAD=0
```

If you run `yarn dev` directly on your host and want fixture files instead of `/var/www`, add:

```bash
SELFLIFY_CONFIG_PATH=./.dev/selflify.config.json
SELFLIFY_PREVIEW_ROOT=./.dev/var-www
SELFLIFY_UPSTREAM=host.docker.internal:3000
```

If you want to use a host-installed Caddy binary instead of the dev container, add:

```bash
SELFLIFY_CADDY_BIN=/usr/local/bin/caddy
```

In local development, the recommended behavior is:

- mock Cloudflare DNS operations
- allow real Caddy reloads inside the dev compose stack
- keep a small rolling backup set for config and Caddy snapshots

## Main flows

- `/setup`: create the first account when the active config file does not have credentials yet
- `/login`: sign in with the configured credentials
- `/sites`: metrics + site inventory + site creation modal
- `/sites/[site]`: update the site, inspect deploys, remove preview deploys or delete the site
- `/settings` manages the domain, DNS, Caddy and credentials

## DNS and preview addresses

Choose the DNS provider during setup or in **Settings → Infrastructure → DNS & TLS**. Existing installations keep Cloudflare and Legacy routing until you change them. External DNS leaves records at your provider untouched, including when you delete a site. A previously saved Cloudflare token stays dormant in this mode. Selflify does not need a RU-CENTER token.

| Preview URL format | Example | Wildcard certificate |
| --- | --- | --- |
| Legacy | `pr-123.app.example.com` | `*.app.example.com` |
| Flat | `pr-123--app.example.com` | `*.example.com` |

The default applies only to new sites. Select a format at creation or in **Site → Configuration**. Changing an existing site changes all its preview URLs. The stable address `app.example.com` and the deploy directories stay the same. Flat slugs cannot contain `--`. The combined deploy name, separator and slug must fit in a 63-character DNS label.

With external DNS, point the apex and `*` to the server. Keep explicit A records for each Legacy site and its wildcard. For example, keep `app` and `*.app` when you configure `_acme-challenge.app`. Check for conflicts with existing names before publishing the wildcard.

### ACME-DNS

Caddy validates the primary wildcard and each Legacy wildcard separately. Use one [ACME-DNS registration](https://github.com/acme-dns/acme-dns#register-endpoint) per wildcard. On the primary DNS service, point `_acme-challenge` and each `_acme-challenge.<legacy-site>` at the respective registration's `fulldomain` with CNAME records. New Flat sites reuse the primary wildcard. The panel and independent HTTPS aliases use direct certificate validation in external mode.

Place the public mapping in `runtime/acme-dns/mapping.json` next to the configuration file. Use the actual hostnames from registration, without trailing dots in the mapping.

```json
{
  "*.example.com": {
    "challenge": "_acme-challenge.example.com",
    "target": "first-id.acme.example.com",
    "credentials_file": "caddy/root.json"
  },
  "*.app.example.com": {
    "challenge": "_acme-challenge.app.example.com",
    "target": "second-id.acme.example.com",
    "credentials_file": "caddy/app.json"
  }
}
```

Each private JSON file under `runtime/acme-dns/caddy/` contains the registration's `username`, `password`, `subdomain` and the API's `server_url`. Keep credentials and database backups private. Use owner-only permissions. The panel, deploy-init and Caddy must see the credentials at the same absolute path. Missing or duplicate registrations prevent applying the new configuration.

For the optional standalone ACME-DNS service, run the primary Compose stack first. Place the existing SQLite database in `runtime/acme-dns/db/acme-dns.db` and the [server configuration](https://github.com/acme-dns/acme-dns/blob/v2.0.2/config.cfg) in `runtime/acme-dns/server/config.cfg`. Set the database path to `/var/lib/acme-dns/acme-dns.db`, disable registration after provisioning, and use `http://acme-dns:8080` for the private API. The Compose file publishes only UDP and TCP 53. Set the bind IP to an address on the server and adjust the network name if the primary Compose project has a different name.

```sh
SELFLIFY_DNS_BIND_IP=192.0.2.10 SELFLIFY_ACME_NETWORK=selflify_acme_dns \
  docker compose -p selflify-acme-dns -f docker-compose.acme-dns.yml up -d
```

Delegate only the verification subzone (for example `acme.example.com`) to this server. Confirm public SOA, NS and CNAME answers before enabling ACME-DNS. Keep the service and its SQLite volume across updates. Registering again would change the CNAME targets.

### Individual preview certificates

HTTP-01 issues a certificate per preview hostname on first use. Caddy asks the panel to verify the hostname and deployment directory before ordering. Allow public inbound traffic on port 80. Account for certificate authority rate limits when choosing this mode.

## Site response headers

Open a site's **Configuration → Response headers** and choose **Add header**. **Set** adds a header or replaces its value, including values from a container. **Omit** removes a header from the response. Delete a rule and save to restore the original behavior.

Choose **Stable** for the main hostname and its alias, **Previews** for preview deploys, or **All deploys** for both. For example, to keep the default indexing restriction only on previews, choose **Omit** for `X-Robots-Tag` on **Stable**. Click **Save headers** to apply changes without redeploying.

Each site supports up to 32 rules. Use one rule per header per scope, with a single line of printable ASCII for each value. Backticks, braces and transport headers such as `Content-Length` are reserved. Rules leave the admin panel and static `/__preview_commit__/` checks unchanged.

## Site Content Security Policy (CSP)

Open **Configuration → Content Security Policy (CSP)**. **Send CSP header** and **Generate nonce** work independently on the stable site, its alias and previews.

### Keep the policy in your HTML

Leave **Send CSP header** off, turn **Generate nonce** on and list `/index.html` under **Static files**. Put the policy in the head before the scripts it controls.

```html
<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-CSP_NONCE'" />
<script nonce="CSP_NONCE" src="/app.js"></script>
```

Selflify replaces the marker in both the meta tag and the script, and sends the same value in the nonce response header. It adds no CSP header. Turning off **Send CSP header** preserves previously saved policies for later use.

### Send a policy from Selflify

Turn on **Send CSP header**. Leave **Default policy** empty to configure just a few routes. Choose **Add route** to enter a path and its complete replacement policy, then **Save CSP**. Remove conflicting CSP or nonce header rules from **Response headers** first.

| Setting        | Example                                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------- |
| Default policy | `default-src 'self'; object-src 'none'; base-uri 'self'`                                                              |
| Route          | `/signin`                                                                                                             |
| Route policy   | `default-src 'self'; script-src 'self' 'nonce-CSP_NONCE'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'` |

An exact path wins over the longest matching prefix such as `/account/*`, then the default applies. Paths are case-sensitive and exclude the query string. The server checks the original URL before SPA fallback. Client-side navigation within an already loaded document keeps its existing CSP until the next document request.

Use `'nonce-CSP_NONCE'` in the default or route policy. The editor also accepts `script-src CSP_NONCE` and expands it to `script-src 'nonce-CSP_NONCE'` on save. This shorthand applies only to the Selflify policy editor. In HTML, use the full nonce source shown above.

For the example above, enable **Generate nonce** and list `/index.html` in **Static files**. Enter one deploy-relative file path per line. Put `nonce="CSP_NONCE"` on each trusted script or style that needs the nonce. Caddy replaces every literal `CSP_NONCE` in the selected file on the way out, including when `/signin` serves `/index.html`. Use only trusted build files. Deployed files stay unchanged.

The same value appears in the policy and the response header, which defaults to `X-CSP-Nonce`. Each separate HTTP request gets its own value, including requests for separate JS files. A selected file or a policy containing `'nonce-CSP_NONCE'` makes the response `private, no-store` even with a custom cache rule. A nonce in the default policy therefore also disables caching for assets covered by that policy.

For containers, Selflify sends the generated value to the app in the `X-CSP-Nonce` request header on routes with a nonce source. With only **Generate nonce** enabled, the container receives a nonce on every request and keeps its own policy. The app must insert it in trusted markup itself. **Nonce header** controls the response header.

The Selflify Caddy module ships in the Caddy, panel and deploy-init images. Rebuild or update them together before enabling CSP. A host-side Caddy binary used for validation or serving needs the same `http.handlers.selflify_csp` module.

## Deploy static builds

Create a deploy token in the site Configuration screen and upload your build with the Selflify CLI. See [HTTPS deployments](docs/https-deploy.md) for CI setup, Docker isolation, storage and limits.

Agents can connect to `/mcp` through an OAuth consent page or a manual token. Choose selected sites or all sites, then grant read, settings, preview or production permissions. Open MCP access in the panel sidebar to manage connections. See [MCP access](docs/mcp.md) for permissions, connection settings and deployment steps.

## Deploy HTTP containers

See [container deployments](docs/container-deploy.md) for digest publication, registry access, and the Storybook MCP setup.

## Dev compose

```bash
docker compose -f docker-compose.dev.yml up --build
```

This runs:

- `deploy-init` to prepare permissions and routing
- `upload` to accept static builds through Caddy

- `selflify` on `http://localhost:3000`
- `cleanup` worker against `/var/www` mounted from `.dev/var-www`
- `caddy` on `http://localhost:8080`

This is the full-fidelity development stack. It is the mode that correctly reflects preview
directories, free-space reporting, masked token display and generated Caddy updates.

The dev stack uses:

- `.dev/selflify.config.example.json` and `.dev/Caddyfile.example` as tracked templates
- `.dev/selflify.config.json` and `.dev/Caddyfile` as local seeded runtime files
- `.dev/var-www` for stable and preview deploy directories

You can still run `yarn dev --hostname 0.0.0.0 --port 3000` directly on the host for isolated UI
work, but that host-side mode is not the full preview stack unless you also override the filesystem
paths manually.

The dev stack now keeps container-native `node_modules` and `.next` volumes, so the Linux container
does not try to reuse host dependencies. This avoids the blank `localhost:3000` / missing SWC
startup failures that happen when macOS host modules leak into the container.

Inside the containers, the base preview root is always `/var/www`.
In development, `docker-compose.dev.yml` mounts local fixture files from `.dev/var-www` into that path.
`Caddy` proxies the admin panel to the `selflify` service inside the compose network by default.
When you intentionally run host-side `yarn dev`, Selflify can still use `docker exec selflify-dev-caddy caddy ...` for validation and password hashing unless `SELFLIFY_CADDY_BIN` is explicitly overridden.

## Dev fixtures

The repo contains minimal static fixture deploys for the current sites in [`.dev/var-www`](/Users/aleksnick/dev/Selflify/.dev/var-www).

Examples:

- [`.dev/var-www/app/stable/index.html`](/Users/aleksnick/dev/Selflify/.dev/var-www/app/stable/index.html)
- [`.dev/var-www/app/pr-6825/index.html`](/Users/aleksnick/dev/Selflify/.dev/var-www/app/pr-6825/index.html)
- [`.dev/var-www/storybook/release-3-189-30/index.html`](/Users/aleksnick/dev/Selflify/.dev/var-www/storybook/release-3-189-30/index.html)

They exist so that local `Caddy` and the `Sites` screen can immediately see stable and preview deploy directories without waiting for real builds.

`docker-compose.dev.yml` and `yarn dev:prepare` seed local `.dev/Caddyfile` and `.dev/selflify.config.json`
from the tracked `.example` files if they do not exist yet. Those real runtime files are gitignored on purpose.

## Source layout

- `src/app`: App Router pages, layouts, route handlers and server actions
- `src/components`: reusable admin UI building blocks
- `src/lib`: auth, config, operations, filesystem and provider logic
- `src/auth.ts`: `next-auth` wiring

## Public website

The marketing site is now maintained separately in `Selflify/selflify.github.io` and published at `https://selflify.github.io/`.

## Production rollout

Production rollout, migration, smoke checks and rollback steps are documented in [docs/production-rollout.md](/Users/aleksnick/dev/Selflify/docs/production-rollout.md).

## Bootstrap installer

To prepare a bootstrap bundle for fresh servers:

```bash
yarn bootstrap:bundle
```

This creates:

- `dist/bootstrap/install-selflify.sh`
- `dist/bootstrap/selflify-bootstrap.tar.gz`

Bootstrap templates live in `bootstrap/`:

- `bootstrap/selflify.config.template.json`
- `bootstrap/Caddyfile.template`

Recommended distribution flow:

1. Push `stable` to `github.com/Selflify/Selflify`.
2. Let the bootstrap publish workflow upload release assets.
3. Let users run a one-liner like:

```bash
curl -fsSL https://github.com/Selflify/Selflify/releases/latest/download/install-selflify.sh | bash
```

What the installer does:

- installs Docker and the Docker Compose plugin
- downloads and extracts the bootstrap bundle into `/opt/selflify` by default
- creates `.env` with generated `AUTH_SECRET` and `SELFLIFY_SETUP_TOKEN` values if it does not exist yet
- creates initial `runtime/selflify.config.json` and `runtime/Caddyfile` from templates if they do not exist yet
- pulls public runtime images from `ghcr.io/selflify/*`
- starts the production stack with `docker compose pull && docker compose up -d`
- binds the setup HTTP port to `127.0.0.1` on the server and requires `SELFLIFY_SETUP_TOKEN`
- downloads `selflify-bootstrap.tar.gz` from the latest GitHub release by default

Production images are published to GitHub Container Registry. After the first successful image publish,
make the `ghcr.io/selflify/selflify`, `ghcr.io/selflify/selflify-cleanup` and
`ghcr.io/selflify/selflify-caddy`, `ghcr.io/selflify/selflify-upload` and
`ghcr.io/selflify/selflify-deploy-init` packages public once in the GitHub UI. After that, fresh servers can
pull them without `docker login`.

The GitHub deploy workflow does not seed runtime config anymore. It expects the server to be bootstrapped
already, with `runtime/selflify.config.json` and `runtime/Caddyfile` persisted on disk.

For production deployments, GitHub Actions sets `SELFLIFY_IMAGE_TAG=sha-<commit>` in the server's
`.env` so all services use the same release. The workflow checks the CSP and ACME-DNS modules in the published
panel, deploy-init and Caddy images. After Compose starts the stack, it verifies each service's
image tag, image ID and state, including the completed deploy-init job and the optional container
runner when enabled. Fresh installations default to the `stable` tag.

What still happens in the UI after bootstrap:

- on your computer, run `ssh -N -L 8080:127.0.0.1:80 user@server` and open `http://127.0.0.1:8080/setup`
- unlock setup with `SELFLIFY_SETUP_TOKEN` from `/opt/selflify/.env`
- create the first account
- enter the main domain, public server IP and Caddy contact email
- choose an external DNS provider or enter a Cloudflare API token
- after setup, use the configured HTTPS domain

To enable public HTTP redirects after setup, run `sudo python3 bootstrap/enable-public-http.py`
and then `docker compose up -d caddy` in the installation directory.

## Cleanup job

`cleanup-previews.sh` now reads the active config path, removes stale preview directories for configured sites and purges orphaned site directories after TTL.

Optional overrides:

```bash
SELFLIFY_CONFIG_PATH=./runtime/selflify.config.json
SELFLIFY_PREVIEW_TTL_DAYS=30
SELFLIFY_ORPHAN_TTL_DAYS=30
SELFLIFY_CLEANUP_INTERVAL_SECONDS=86400
```
