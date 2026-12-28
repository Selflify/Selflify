import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { type SelflifyConfig, type SiteConfig } from "@/lib/config/schema";
import { createDefaultConfig } from "@/lib/config/service";
import {
  createCaddyGateway,
  generateCaddyfile,
  resolveCaddyCommand,
  resolveCaddyCommandAdminAddress,
  resolveCaddyCommandConfigPath,
} from "@/lib/system/caddy";

function createSite(partial?: Partial<SiteConfig>): SiteConfig {
  return {
    slug: "app",
    name: "App",
    mainBranch: "stable",
    stableAlias: null,
    stableAliasAutoTls: false,
    stableAliasUseCloudflare: true,
    previewAuth: {
      enabled: true,
      login: "preview-user",
      passwordHash: "hashed-secret",
    },
    createdAt: "2026-03-26T18:00:00.000Z",
    updatedAt: "2026-03-26T18:00:00.000Z",
    ...partial,
  };
}

function createConfig(site: SiteConfig, partial?: Partial<SelflifyConfig>): SelflifyConfig {
  const base = createDefaultConfig();

  return {
    ...base,
    admin: {
      login: "owner",
      passwordHash: "hash",
      configuredAt: "2026-04-07T12:00:00.000Z",
    },
    ...partial,
    server: {
      ...base.server,
      domain: "example.dev",
      previewRootDir: "/var/www",
      selflifyUpstream: "selflify:3000",
      caddyContactEmail: "dev@example.dev",
      cloudflareApiToken: "cf-token",
      ...(partial?.server ?? {}),
    },
    sites: [site],
  };
}

describe("generateCaddyfile", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses one external registration for the base wildcard and one per Legacy site", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "selflify-acmedns-"));
    try {
      vi.stubEnv("SELFLIFY_CONFIG_PATH", path.join(dir, "config.json"));
      vi.stubEnv("SELFLIFY_DEV_MODE", "0");
      vi.stubEnv("SELFLIFY_MOCK_CLOUDFLARE", "0");
      const config = createConfig(createSite());
      config.server.dnsProvider = "external";
      config.server.certificateValidation = "acme-dns";
      config.sites.push(createSite({ slug: "docs", previewUrlFormat: "flat" }));
      expect(() => generateCaddyfile(config)).toThrow("mapping.json");
      const base = path.join(dir, "acme-dns");
      await fs.mkdir(path.join(base, "caddy"), { recursive: true });
      const map: Record<string, unknown> = {};
      for (const [slug, domain] of [
        ["app", "app.example.dev"],
        ["root", "example.dev"],
      ]) {
        map[`*.${domain}`] = {
          target: `${slug}.acme.example.dev`,
          challenge: `_acme-challenge.${domain}`,
          credentials_file: `caddy/${slug}.json`,
        };
        await fs.writeFile(
          path.join(base, "caddy", slug + ".json"),
          JSON.stringify({
            username: "test",
            password: "private-secret",
            subdomain: slug,
            server_url: "http://acme-dns:8080",
          }),
        );
      }
      await fs.writeFile(path.join(base, "mapping.json"), JSON.stringify(map));
      const text = generateCaddyfile(config);
      expect(text.match(/dns acmedns /g)).toHaveLength(2);
      expect(text).toContain("dns_challenge_override_domain app.acme.example.dev");
      expect(text).toContain("dns_challenge_override_domain root.acme.example.dev");
      expect(text).not.toContain("*.docs.example.dev");
      expect(text).not.toMatch(/cloudflare|cf-token|private-secret/);
      config.sites[1].previewUrlFormat = "legacy";
      expect(() => generateCaddyfile(config)).toThrow("*.docs.example.dev");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("requires explicit authorization before issuing individual preview certificates", () => {
    const config = createConfig(createSite({ previewUrlFormat: "flat" }));
    config.server.dnsProvider = "external";
    config.server.certificateValidation = "http-01";
    expect(generateCaddyfile(config)).toContain(
      "ask http://selflify:3000/api/internal/allow-preview",
    );
    expect(generateCaddyfile(config)).toContain("disable_tlsalpn_challenge");
  });

  it("issues stable certificates even when a flat preview wildcard uses on-demand TLS", () => {
    const config = createConfig(createSite({ previewUrlFormat: "flat" }));
    config.sites.push(
      createSite({ slug: "docs", stableAlias: "docs-alias.example.dev", stableAliasAutoTls: true }),
      createSite({ slug: "tools", stableAlias: "http-only.example.dev" }),
    );
    config.server.dnsProvider = "external";
    config.server.certificateValidation = "http-01";
    const text = generateCaddyfile(config);
    for (const host of ["app", "docs", "tools", "docs-alias"]) {
      expect(text).toContain(`\n${host}.example.dev {\n    tls force_automate\n`);
    }
    expect(text).toContain("http://http-only.example.dev {\n    import common_headers");
    expect(text).toContain("*.example.dev {\n    tls {\n        on_demand");
    expect(text).not.toContain("dns cloudflare");
  });

  it("keeps explicitly managed aliases valid when previews use HTTP-01", () => {
    const config = createConfig(
      createSite({
        previewUrlFormat: "flat",
        stableAlias: "www.example.com",
        stableAliasAutoTls: true,
      }),
    );
    config.server.certificateValidation = "http-01";
    const text = generateCaddyfile(config);
    expect(text).toContain("www.example.com {\n    import tls_cf");
    expect(text).toContain("(tls_cf) {\n    tls force_automate {\n        dns cloudflare cf-token");
    expect(text).toContain("app.example.dev {\n    tls force_automate");
  });

  it("rejects ambiguous flat site slugs and collisions with other sites", () => {
    const config = createConfig(createSite({ previewUrlFormat: "flat" }));
    config.sites.push(createSite({ slug: "pr-1--app" }));
    expect(() => generateCaddyfile(config)).toThrow("conflicts");
    config.sites.shift();
    config.sites[0].previewUrlFormat = "flat";
    expect(() => generateCaddyfile(config)).toThrow("consecutive dashes");
  });

  it("serves first launch on HTTP until the admin is configured", () => {
    vi.stubEnv("SELFLIFY_DEV_MODE", "0");
    const config = createDefaultConfig();
    config.server.serverIp = "203.0.113.10";
    const bootstrap = generateCaddyfile(config);
    expect(bootstrap).toContain("auto_https off");
    expect(bootstrap).toContain(`:80 {
    import common_site
    import panel_security_headers

    reverse_proxy ${config.server.selflifyUpstream}
}`);
    config.admin = {
      login: "owner",
      passwordHash: "hash",
      configuredAt: "2026-04-07T12:00:00.000Z",
    };
    const configured = generateCaddyfile(config);
    expect(configured).not.toContain("auto_https off");
    expect(configured).not.toContain("\n:80 {");
    expect(configured).toContain(`${config.server.domain} {`);
  });

  it("renders apex proxy, preview auth and stable root mapping", () => {
    const config = createConfig(createSite());
    const rendered = generateCaddyfile(config);
    const commonHeadersBlock = rendered.match(/\(common_headers\) \{[\s\S]*?\n\}/)?.[0] ?? "";

    expect(rendered).toContain("reverse_proxy selflify:3000");
    expect(rendered).toContain("dns cloudflare cf-token");
    expect(rendered).toContain("root * /var/www/app/{labels.3}");
    expect(rendered).toContain("root * /var/www/app/stable");
    expect(rendered).toContain("preview-user hashed-secret");
    expect(rendered).toContain("output file /var/log/caddy/access.log");
    expect(rendered).toContain("roll_keep 10");
    expect(rendered).toContain("request>uri query {\n                    replace ticket REDACTED");
    expect(rendered).toContain(
      "origins http://0.0.0.0:2019 http://127.0.0.1:2019 http://localhost:2019 http://caddy:2019",
    );
    expect(rendered).toContain("(panel_security_headers) {");
    expect(rendered).toContain('X-Frame-Options "DENY"');
    expect(rendered).toContain("Content-Security-Policy \"frame-ancestors 'none'\"");
    expect(commonHeadersBlock).not.toContain('X-Frame-Options "DENY"');
    expect(commonHeadersBlock).not.toContain("Content-Security-Policy \"frame-ancestors 'none'\"");
    expect(rendered).toContain(`example.dev {
    import common_site
    import panel_security_headers`);
    expect(rendered).toContain("app.example.dev {");
    expect(rendered).toContain("*.app.example.dev {");
  });

  it("scopes response headers to site hosts and preserves static roots and preview auth", () => {
    const config = createConfig(
      createSite({
        stableAlias: "www.example.com",
        responseHeaders: [
          { name: "X-Site", value: "site value", scope: "all" },
          { name: "X-Robots-Tag", value: null, scope: "stable" },
          { name: "X-Preview", value: "yes", scope: "preview" },
        ],
      }),
    );
    const rendered = generateCaddyfile(config);
    const [panel, siteBlocks] = rendered.split("\napp.example.dev {");
    const [stable, previews] = siteBlocks.split("*.app.example.dev {");
    expect(panel).not.toContain("X-Site");
    expect(stable.match(/>X-Site `site value`/g)).toHaveLength(2);
    expect(stable.match(/-X-Robots-Tag/g)).toHaveLength(2);
    expect(stable).not.toContain("X-Preview");
    expect(stable).toContain("root * /var/www/app/stable");
    expect(previews).toContain(">X-Site `site value`");
    expect(previews).toContain(">X-Preview `yes`");
    expect(previews).not.toContain("-X-Robots-Tag");
    expect(previews).toContain("basic_auth {");
    expect(previews).toContain("root * /var/www/app/{labels.3}");
  });

  it("keeps the panel reachable over the configured server ip", () => {
    const config = createConfig(createSite(), {
      server: {
        ...createDefaultConfig().server,
        domain: "example.dev",
        serverIp: "203.0.113.10",
        previewRootDir: "/var/www",
        selflifyUpstream: "selflify:3000",
        caddyContactEmail: "dev@example.dev",
        cloudflareApiToken: "cf-token",
      },
    });
    const rendered = generateCaddyfile(config);

    expect(rendered).toContain("http://203.0.113.10");
    expect(rendered).toContain("reverse_proxy selflify:3000");
  });

  it("redirects plain-http server ip traffic to the primary domain after setup in production", () => {
    const configured = createConfig(createSite(), {
      admin: {
        login: "owner",
        passwordHash: "hash",
        configuredAt: "2026-04-07T12:00:00.000Z",
      },
      server: {
        ...createDefaultConfig().server,
        domain: "example.dev",
        serverIp: "203.0.113.10",
        previewRootDir: "/var/www",
        selflifyUpstream: "selflify:3000",
        caddyContactEmail: "dev@example.dev",
        cloudflareApiToken: "cf-token",
      },
    });
    const rendered = generateCaddyfile(configured);

    expect(rendered).toContain("http://203.0.113.10");
    expect(rendered).toContain("redir https://example.dev{uri} 308");
    expect(rendered).not.toContain(`http://203.0.113.10 {
    import common_site

    reverse_proxy selflify:3000
}`);
  });

  it("keeps the server ip route available in mocked runtimes even after setup", () => {
    vi.stubEnv("SELFLIFY_MOCK_CLOUDFLARE", "1");

    const configured = createConfig(createSite(), {
      admin: {
        login: "owner",
        passwordHash: "hash",
        configuredAt: "2026-04-07T12:00:00.000Z",
      },
      server: {
        ...createDefaultConfig().server,
        domain: "example.dev",
        serverIp: "203.0.113.10",
        previewRootDir: "/var/www",
        selflifyUpstream: "selflify:3000",
        caddyContactEmail: "dev@example.dev",
        cloudflareApiToken: "cf-token",
      },
    });
    const rendered = generateCaddyfile(configured);

    expect(rendered).toContain(`http://203.0.113.10 {
    import common_site
    import panel_security_headers

    reverse_proxy selflify:3000
}`);
    expect(rendered).not.toContain("redir https://example.dev{uri} 308");
  });

  it("omits preview basic auth and tls_cf import when no token or auth is configured", () => {
    const config = createConfig(
      createSite({
        previewAuth: {
          enabled: false,
          login: null,
          passwordHash: null,
        },
      }),
      {
        server: {
          ...createDefaultConfig().server,
          domain: "example.dev",
          previewRootDir: "/var/www",
          selflifyUpstream: "selflify:3000",
          caddyContactEmail: "dev@example.dev",
          cloudflareApiToken: "",
        },
      },
    );
    const rendered = generateCaddyfile(config);

    expect(rendered).not.toContain("dns cloudflare");
    expect(rendered).not.toContain("basic_auth {");
    expect(rendered).toContain("import common_headers");
    expect(rendered).toContain("import static_cache");
  });

  it("omits managed tls imports when cloudflare is mocked even if a token is present", () => {
    vi.stubEnv("SELFLIFY_MOCK_CLOUDFLARE", "1");

    const config = createConfig(createSite());
    const rendered = generateCaddyfile(config);

    expect(rendered).not.toContain("dns cloudflare");
    expect(rendered).not.toContain("import tls_cf");
    expect(rendered).toContain("import common_headers");
    expect(rendered).toContain("import static_cache");
  });

  it("uses host.docker.internal for the default dev upstream when Next.js runs on the host", () => {
    vi.stubEnv("NODE_ENV", "development");

    const config = createConfig(createSite());
    const rendered = generateCaddyfile(config);

    expect(rendered).toContain("auto_https off");
    expect(rendered).toContain("http://example.dev");
    expect(rendered).toContain("http://app.example.dev {");
    expect(rendered).toContain("http://*.app.example.dev {");
    expect(rendered).toContain("reverse_proxy host.docker.internal:3000");
  });

  it("serves the stable branch from an optional alias without exposing preview hosts there", () => {
    const config = createConfig(
      createSite({
        stableAlias: "www.example.com",
        stableAliasAutoTls: true,
        stableAliasUseCloudflare: true,
      }),
    );
    const rendered = generateCaddyfile(config);

    expect(rendered).toContain("app.example.dev {");
    expect(rendered).toContain("www.example.com {");
    expect(rendered).toContain("*.app.example.dev {");
    expect(rendered).toContain("root * /var/www/app/stable");
    expect(rendered).not.toContain("www.example.com, *.app.example.dev");
    expect(rendered).toContain("dns cloudflare cf-token");
  });

  it("keeps the stable alias on plain http when alias tls is disabled", () => {
    const config = createConfig(
      createSite({
        stableAlias: "www.example.com",
        stableAliasAutoTls: false,
        stableAliasUseCloudflare: true,
      }),
    );
    const rendered = generateCaddyfile(config);

    expect(rendered).toContain("http://www.example.com {");
    expect(rendered).not.toContain("\nwww.example.com {\n");
  });

  it("shares marker routing and SPA fallback across stable, alias and preview hosts", () => {
    const rendered = generateCaddyfile(
      createConfig(createSite({ stableAlias: "www.example.com" })),
    );

    expect(rendered.match(/import spa_files/g)).toHaveLength(3);
    expect(rendered).toContain('header /__preview_commit__/* Cache-Control "no-store"');
    expect(rendered).toMatch(/handle \/__preview_commit__\/\* \{\s+file_server\s+\}/);
    expect(rendered).toContain("@managed file .selflify/current/index.html");
    expect(rendered).toContain("respond @internal 404");
  });

  it("lets the alias use direct tls even when the canonical site still uses cloudflare dns", () => {
    const config = createConfig(
      createSite({
        stableAlias: "www.example.com",
        stableAliasAutoTls: true,
        stableAliasUseCloudflare: false,
      }),
    );
    const rendered = generateCaddyfile(config);

    expect(rendered).toContain("app.example.dev {");
    expect(rendered).toContain("www.example.com {");
    expect(rendered).toContain("    import tls_cf");
    expect(rendered).toContain(
      "www.example.com {\n    import common_headers\n    import static_cache",
    );
    expect(rendered).not.toContain("www.example.com {\n    import tls_cf");
  });

  it("uses docker exec for caddy commands in development when no explicit local binary is configured", () => {
    vi.stubEnv("NODE_ENV", "development");

    const config = createConfig(createSite());
    const command = resolveCaddyCommand(config, ["hash-password", "--plaintext", "secret"]);

    expect(command.command).toBe("docker");
    expect(command.args).toEqual([
      "exec",
      "selflify-dev-caddy",
      "caddy",
      "hash-password",
      "--plaintext",
      "secret",
    ]);
    expect(resolveCaddyCommandConfigPath(config)).toBe("/etc/caddy/Caddyfile");
    expect(resolveCaddyCommandAdminAddress(config)).toBe("0.0.0.0:2019");
  });

  it("uses the configured local caddy binary when it is explicitly overridden", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SELFLIFY_CADDY_BIN", "/usr/local/bin/caddy");

    const config = createConfig(createSite());
    const command = resolveCaddyCommand(config, ["validate"]);

    expect(command.command).toBe("/usr/local/bin/caddy");
    expect(command.args).toEqual(["validate"]);
    expect(resolveCaddyCommandConfigPath(config)).toBe(config.server.caddyConfigPath);
    expect(resolveCaddyCommandAdminAddress(config)).toBe("caddy:2019");
  });

  it("uses the modern basic_auth directive for preview protection", () => {
    const config = createConfig(createSite());
    const rendered = generateCaddyfile(config);

    expect(rendered).toContain("basic_auth {");
    expect(rendered).not.toContain("basicauth {");
  });

  it("reloads through the admin API when running with a local caddy binary", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "selflify-caddy-test-"));
    const config = createConfig(createSite(), {
      server: {
        ...createDefaultConfig().server,
        domain: "example.dev",
        previewRootDir: "/var/www",
        selflifyUpstream: "selflify:3000",
        caddyContactEmail: "dev@example.dev",
        cloudflareApiToken: "cf-token",
        caddyConfigPath: path.join(tempDir, "Caddyfile"),
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("", {
        status: 200,
      }),
    );
    const commandRunner = vi.fn();
    const gateway = createCaddyGateway(commandRunner, fetchMock as typeof fetch);

    await gateway.writeGeneratedConfig(config);
    await gateway.reload(config);

    expect(commandRunner).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith("http://caddy:2019/load", {
      method: "POST",
      headers: {
        "Content-Type": "text/caddyfile",
        Origin: "http://0.0.0.0:2019",
      },
      body: expect.stringContaining("reverse_proxy selflify:3000"),
    });

    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("writes the generated Caddyfile with 0600 permissions", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "selflify-caddy-perms-"));
    const target = path.join(tempDir, "Caddyfile");
    const gateway = createCaddyGateway();
    const config = createConfig(createSite(), {
      server: {
        ...createDefaultConfig().server,
        domain: "example.dev",
        previewRootDir: "/var/www",
        selflifyUpstream: "selflify:3000",
        caddyContactEmail: "dev@example.dev",
        cloudflareApiToken: "cf-token",
        caddyConfigPath: target,
      },
    });

    await gateway.writeGeneratedConfig(config);

    const stats = await fs.stat(target);
    expect(stats.mode & 0o777).toBe(0o600);

    await fs.rm(tempDir, { recursive: true, force: true });
  });
});
