import fs from "node:fs/promises";
import path from "node:path";

import { siteCspSchema } from "@/lib/config/csp";
import { responseHeadersSchema } from "@/lib/config/response-headers";
import type { SelflifyConfig, SiteConfig } from "@/lib/config/schema";
import {
  getEffectiveCaddyAdminAddress,
  getEffectiveCaddyBinaryPath,
  getEffectiveCaddyContainerName,
  getEffectiveCaddyConfigPath,
  getEffectivePreviewRoot,
  getEffectiveSelflifyUpstream,
} from "@/lib/config/paths";
import { containerHostname } from "@/lib/containers/schema";
import { isAdminConfigured } from "@/lib/config/service";
import { commonResponseHeaders, staticCacheControl } from "@/lib/sites/headers";
import { runCommand } from "@/lib/system/commands";
import type { CaddyGateway, CommandRunner } from "@/lib/system/ports";
import {
  isDevelopmentRuntime,
  shouldMockCloudflare,
  shouldSkipCaddyReload,
} from "@/lib/system/runtime";

function renderTlsBlock(token: string): string {
  if (!token) {
    return "";
  }

  return `
(tls_cf) {
    tls {
        dns cloudflare ${token}
    }
}
`;
}

function renderCommonSiteImports(hasToken: boolean): string {
  return hasToken
    ? "    import tls_cf\n    import common_headers\n    import static_cache"
    : "    import common_headers\n    import static_cache";
}

type CaddyCommandSpec = {
  command: string;
  args: string[];
  containerized: boolean;
};

const DEV_CONTAINER_CADDY_CONFIG_PATH = "/etc/caddy/Caddyfile";
const DEV_CONTAINER_CADDY_ADMIN_ADDRESS = "0.0.0.0:2019";
const CADDY_ADMIN_BIND_ADDRESS = "0.0.0.0:2019";
const DEFAULT_CADDY_ADMIN_ORIGINS = [
  "http://0.0.0.0:2019",
  "http://127.0.0.1:2019",
  "http://localhost:2019",
];
const DEFAULT_CADDY_ADMIN_FETCH_ORIGIN = `http://${CADDY_ADMIN_BIND_ADDRESS}`;

function isSpawnNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function getCommandFailureDetails(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const stderr = (error as { stderr?: unknown }).stderr;

    if (typeof stderr === "string" && stderr.trim()) {
      return stderr.trim();
    }
  }

  return error instanceof Error ? error.message : "Unknown command failure.";
}

function shouldUseContainerizedCaddy(config: SelflifyConfig): boolean {
  return isDevelopmentRuntime() && getEffectiveCaddyBinaryPath(config) === "caddy";
}

function normalizeAdminAddressForCli(value: string): string {
  const trimmed = value.trim();

  if (!trimmed) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);

    return parsed.host || trimmed;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function normalizeAdminOrigin(value: string): string | null {
  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);

    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return `http://${normalizeAdminAddressForCli(trimmed)}`;
  }
}

function normalizeAdminApiBaseUrl(value: string): string {
  const trimmed = value.trim();

  if (!trimmed) {
    return "http://127.0.0.1:2019";
  }

  try {
    const parsed = new URL(trimmed);

    parsed.pathname = "";
    parsed.search = "";
    parsed.hash = "";

    return parsed.toString().replace(/\/$/, "");
  } catch {
    return `http://${normalizeAdminAddressForCli(trimmed)}`;
  }
}

function renderAdminBlock(config: SelflifyConfig): string {
  const bind = process.env.SELFLIFY_CADDY_ADMIN_BIND ?? CADDY_ADMIN_BIND_ADDRESS;
  if (bind.startsWith("unix/")) return `    admin ${bind}`;
  const origins = new Set(DEFAULT_CADDY_ADMIN_ORIGINS);
  const configuredOrigin = normalizeAdminOrigin(getEffectiveCaddyAdminAddress(config));

  if (configuredOrigin) {
    origins.add(configuredOrigin);
  }

  return `    admin ${bind} {
        origins ${Array.from(origins).join(" ")}
    }`;
}

export function resolveCaddyCommand(config: SelflifyConfig, args: string[]): CaddyCommandSpec {
  if (shouldUseContainerizedCaddy(config)) {
    return {
      command: "docker",
      args: ["exec", getEffectiveCaddyContainerName(), "caddy", ...args],
      containerized: true,
    };
  }

  return {
    command: getEffectiveCaddyBinaryPath(config),
    args,
    containerized: false,
  };
}

export function resolveCaddyCommandConfigPath(config: SelflifyConfig): string {
  return shouldUseContainerizedCaddy(config)
    ? DEV_CONTAINER_CADDY_CONFIG_PATH
    : getEffectiveCaddyConfigPath(config);
}

export function resolveCaddyCommandAdminAddress(config: SelflifyConfig): string {
  const rawAddress =
    process.env.SELFLIFY_CADDY_ADMIN_BIND ??
    (shouldUseContainerizedCaddy(config)
      ? DEV_CONTAINER_CADDY_ADMIN_ADDRESS
      : getEffectiveCaddyAdminAddress(config));

  return normalizeAdminAddressForCli(rawAddress);
}

async function runCaddyCommand(
  config: SelflifyConfig,
  args: string[],
  commandRunner: CommandRunner,
): Promise<string> {
  const spec = resolveCaddyCommand(config, args);

  try {
    return await commandRunner(spec.command, spec.args);
  } catch (error) {
    if (spec.containerized) {
      throw new Error(
        `Caddy is not available in local development. Start it with \`docker compose -f docker-compose.dev.yml up -d caddy cleanup\`, or set \`SELFLIFY_CADDY_BIN\` to a local caddy binary. Details: ${getCommandFailureDetails(error)}`,
      );
    }

    if (isSpawnNotFound(error)) {
      throw new Error(
        `Caddy binary not found: ${spec.command}. Install Caddy or set \`SELFLIFY_CADDY_BIN\` to a valid binary path.`,
      );
    }

    throw error;
  }
}

function withDevScheme(host: string): string {
  return isDevelopmentRuntime() && !host.startsWith("http://") ? `http://${host}` : host;
}

function getSitePreviewWildcardHost(config: SelflifyConfig, site: SiteConfig): string {
  return `*.${site.slug}.${config.server.domain}`;
}

function renderSiteHandlers(site: SiteConfig, scope: "stable" | "preview"): string {
  const handlers: string[] = [];
  const release = scope === "stable" ? site.container?.active : undefined;
  if (site.csp && (site.csp.headerEnabled !== false || site.csp.nonce)) {
    const { headerEnabled, defaultPolicy, routes, nonce } = siteCspSchema.parse(site.csp);
    // Resolve file_server's implicit directory index before comparing the allowlist.
    if (nonce && !release) {
      handlers.push(
        "@nonceIndex {",
        "    path */",
        "    file {path}index.html {path}index.txt",
        "}",
        "rewrite @nonceIndex {http.matchers.file.relative}",
      );
    }
    handlers.push("selflify_csp {");
    if (release) handlers.push("    proxy");
    if (headerEnabled !== false) {
      if (defaultPolicy) handlers.push(`    default \`${defaultPolicy}\``);
      for (const rule of routes) {
        handlers.push(`    route ${rule.path} \`${rule.policy}\``);
      }
    }
    if (nonce) handlers.push(`    nonce ${nonce.header} ${nonce.files.join(" ")}`);
    handlers.push("}");
  }

  // Deferred site headers run inside the CSP handler so a cache override cannot
  // make a nonce response reusable. The marker branch bypasses both handlers.
  const rules = responseHeadersSchema
    .parse(site.responseHeaders ?? [])
    .filter((rule) => rule.scope === "all" || rule.scope === scope);
  if (rules.length) {
    handlers.push("header {");
    for (const { name, value } of rules) {
      handlers.push(value === null ? `    -${name}` : `    >${name} \`${value}\``);
    }
    handlers.push("}");
  }

  const target = release
    ? `reverse_proxy ${containerHostname(release.id)}:${release.port}`
    : "import spa_files";
  if (!handlers.length) return target;
  if (release) handlers.push(target);
  return `${release ? "route" : target} {
        ${handlers.join("\n        ")}
    }`;
}

function renderStableHostBlock(
  hosts: string[],
  config: SelflifyConfig,
  site: SiteConfig,
  useManagedTls: boolean,
): string {
  const previewRoot = path.join(getEffectivePreviewRoot(config), site.slug).replace(/\\/g, "/");
  const stableHosts = hosts.map(withDevScheme).join(", ");
  const handlers = renderSiteHandlers(site, "stable");

  const release = site.container?.active;
  if (release) {
    const tls = useManagedTls ? "    import tls_cf\n" : "";
    return `${stableHosts} {
${tls}    import common_headers
    ${handlers}
}
`;
  }

  return `${stableHosts} {
${renderCommonSiteImports(useManagedTls)}

    root * ${previewRoot}/${site.mainBranch}
    ${handlers}
}
`;
}

function renderStableBlock(config: SelflifyConfig, site: SiteConfig): string {
  const usesManagedTls = Boolean(config.server.cloudflareApiToken) && !shouldMockCloudflare();

  return renderStableHostBlock(
    [`${site.slug}.${config.server.domain}`],
    config,
    site,
    usesManagedTls,
  );
}

function renderStableAliasBlock(config: SelflifyConfig, site: SiteConfig): string {
  if (!site.stableAlias) {
    return "";
  }

  const usesManagedTls =
    Boolean(config.server.cloudflareApiToken) &&
    !shouldMockCloudflare() &&
    site.stableAliasUseCloudflare;

  return site.stableAliasAutoTls
    ? renderStableHostBlock([site.stableAlias], config, site, usesManagedTls)
    : renderStableHostBlock([`http://${site.stableAlias}`], config, site, false);
}

function renderPreviewBlock(config: SelflifyConfig, site: SiteConfig): string {
  const previewRoot = path.join(getEffectivePreviewRoot(config), site.slug).replace(/\\/g, "/");
  const authBlock =
    site.previewAuth.enabled && site.previewAuth.login && site.previewAuth.passwordHash
      ? `
        basic_auth {
            ${site.previewAuth.login} ${site.previewAuth.passwordHash}
        }
`
      : "";
  const previewHost = getSitePreviewWildcardHost(config, site);

  return `${withDevScheme(previewHost)} {
    import common_site

${authBlock}    root * ${previewRoot}/{labels.3}
    ${renderSiteHandlers(site, "preview")}
}
`;
}

function renderSiteBlocks(config: SelflifyConfig, site: SiteConfig): string {
  return [
    renderStableBlock(config, site),
    renderStableAliasBlock(config, site),
    renderPreviewBlock(config, site),
  ]
    .filter(Boolean)
    .join("\n");
}

function renderSelflifyPanelBlocks(config: SelflifyConfig): string {
  if (!isAdminConfigured(config) && !isDevelopmentRuntime()) {
    return `:80 {
    import common_site
    import panel_security_headers

    reverse_proxy ${getEffectiveSelflifyUpstream(config)}
}`;
  }

  const panelHosts = isDevelopmentRuntime()
    ? [
        ...new Set([withDevScheme(config.server.domain), "http://localhost", "http://127.0.0.1"]),
      ].join(", ")
    : withDevScheme(config.server.domain);
  const blocks = [
    `${panelHosts} {
    import common_site
    import panel_security_headers

    handle /api/deploy/v1/images {
        request_body {
            max_size 4KiB
        }
        reverse_proxy ${getEffectiveSelflifyUpstream(config)}
    }
    handle /api/deploy/v1/* {
        request_body {
            max_size 128MiB
        }
        reverse_proxy ${process.env.SELFLIFY_UPLOAD_UPSTREAM ?? "upload:3001"}
    }
    handle {
        reverse_proxy ${getEffectiveSelflifyUpstream(config)}
    }
}`,
  ];

  if (
    config.server.serverIp.trim() &&
    !(isDevelopmentRuntime() && ["127.0.0.1", "localhost"].includes(config.server.serverIp.trim()))
  ) {
    const shouldRedirectIpToDomain =
      isAdminConfigured(config) && !isDevelopmentRuntime() && !shouldMockCloudflare();

    blocks.push(
      shouldRedirectIpToDomain
        ? `http://${config.server.serverIp.trim()} {
    import common_site
    import panel_security_headers

    redir https://${config.server.domain}{uri} 308
}`
        : `http://${config.server.serverIp.trim()} {
    import common_site
    import panel_security_headers

    reverse_proxy ${getEffectiveSelflifyUpstream(config)}
}`,
    );
  }

  return blocks.join("\n\n");
}

export function generateCaddyfile(config: SelflifyConfig): string {
  const usesManagedTls = Boolean(config.server.cloudflareApiToken) && !shouldMockCloudflare();
  const autoHttps =
    isDevelopmentRuntime() || !isAdminConfigured(config) ? "    auto_https off\n" : "";
  const siteBlocks = config.sites
    .slice()
    .sort((left, right) => left.slug.localeCompare(right.slug))
    .map((site) => renderSiteBlocks(config, site))
    .join("\n");

  return `{
${renderAdminBlock(config)}
    email ${config.server.caddyContactEmail}
${autoHttps}}
${renderTlsBlock(usesManagedTls ? config.server.cloudflareApiToken : "")}
(common_headers) {
    header {
${Object.entries(commonResponseHeaders)
  .map(([name, value]) => `        ${name} "${value}"`)
  .join("\n")}
    }
}

(panel_security_headers) {
    header {
        X-Frame-Options "DENY"
        Content-Security-Policy "frame-ancestors 'none'"
    }
}

(static_cache) {
    @static {
        path *.js *.mjs *.css *.map *.png *.jpg *.jpeg *.gif *.svg *.webp *.ico *.woff *.woff2 *.ttf *.eot
    }
    header @static Cache-Control "${staticCacheControl.assets}"

    @html {
        path *.html /
    }
    header @html Cache-Control "${staticCacheControl.html}"
}

(common_site) {
${renderCommonSiteImports(usesManagedTls)}

    encode gzip zstd

    log {
        output file /var/log/caddy/access.log {
            roll_size 20MiB
            roll_keep 10
            roll_keep_for 720h
        }
        format filter {
            wrap json
            fields {
                request>uri query {
                    replace ticket REDACTED
                }
            }
        }
        level INFO
    }
}

(spa_files) {
    header /__preview_commit__/* Cache-Control "no-store"
    route {
        @internal path /.selflify /.selflify/* */.selflify */.selflify/*
        respond @internal 404
        @managed file .selflify/current/index.html
        root @managed {http.vars.root}/.selflify/current
        handle /__preview_commit__/* {
            file_server
        }
        handle {
            route {
                try_files {path} {path}/ /index.html
                {block}
                file_server
            }
        }
    }
}

${renderSelflifyPanelBlocks(config)}
${siteBlocks}`.trim();
}

export function createCaddyGateway(
  commandRunner: CommandRunner = runCommand,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): CaddyGateway {
  return {
    async writeGeneratedConfig(config) {
      const target = getEffectiveCaddyConfigPath(config);
      const rendered = generateCaddyfile(config);

      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, `${rendered}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await fs.chmod(target, 0o600);

      return target;
    },
    async validateConfig(config) {
      const configPath = resolveCaddyCommandConfigPath(config);

      await runCaddyCommand(
        config,
        ["validate", "--config", configPath, "--adapter", "caddyfile"],
        commandRunner,
      );
    },
    async reload(config) {
      if (shouldSkipCaddyReload()) {
        return;
      }

      if (
        shouldUseContainerizedCaddy(config) ||
        getEffectiveCaddyAdminAddress(config).startsWith("unix/")
      ) {
        const configPath = resolveCaddyCommandConfigPath(config);
        const adminAddress = resolveCaddyCommandAdminAddress(config);

        await runCaddyCommand(
          config,
          ["reload", "--address", adminAddress, "--config", configPath, "--adapter", "caddyfile"],
          commandRunner,
        );

        return;
      }

      const configPath = getEffectiveCaddyConfigPath(config);
      const rawAdminAddress = getEffectiveCaddyAdminAddress(config);
      const adminBaseUrl = normalizeAdminApiBaseUrl(rawAdminAddress);
      const payload = await fs.readFile(configPath, "utf8");
      const response = await fetchImpl(`${adminBaseUrl}/load`, {
        method: "POST",
        headers: {
          "Content-Type": "text/caddyfile",
          Origin: DEFAULT_CADDY_ADMIN_FETCH_ORIGIN,
        },
        body: payload,
      });

      if (!response.ok) {
        const details = (await response.text()).trim();
        const suffix = details ? ` ${details}` : "";

        throw new Error(
          `Caddy admin API reload failed (${response.status} ${response.statusText}).${suffix}`,
        );
      }
    },
    async hashPassword(config, password) {
      return runCaddyCommand(config, ["hash-password", "--plaintext", password], commandRunner);
    },
  };
}

export const caddyGateway = createCaddyGateway();

export async function writeGeneratedCaddyfile(config: SelflifyConfig): Promise<string> {
  return caddyGateway.writeGeneratedConfig(config);
}

export async function validateCaddyfile(config: SelflifyConfig): Promise<void> {
  await caddyGateway.validateConfig(config);
}

export async function reloadCaddy(config: SelflifyConfig): Promise<void> {
  await caddyGateway.reload(config);
}

export async function hashPasswordWithCaddy(
  config: SelflifyConfig,
  password: string,
): Promise<string> {
  return caddyGateway.hashPassword(config, password);
}
