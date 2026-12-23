FROM caddy:builder AS builder

COPY docker/caddy/csp /src/csp
RUN xcaddy build \
    --with github.com/caddy-dns/cloudflare@v0.2.4 \
    --with github.com/Selflify/Selflify/docker/caddy/csp=/src/csp

FROM caddy:latest

COPY --from=builder /usr/bin/caddy /usr/bin/caddy
