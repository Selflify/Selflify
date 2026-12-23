import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { siteConfigSchema } from "@/lib/config/schema";
import { createDefaultConfig, readSelflifyConfig, writeSelflifyConfig } from "@/lib/config/service";
import { ConfigConflictError, runConfigOperation } from "@/lib/operations";
import { ensureSiteDirectories, removeSiteDirectory } from "@/lib/sites/service";
import { updateSiteCsp, updateSiteResponseHeaders } from "@/lib/use-cases/sites";

const tempDirs: string[] = [];
const originalEnv = { ...process.env };

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "selflify-operations-test-"));
  tempDirs.push(dir);
  return dir;
}

async function writeFakeCaddyBinary(dir: string): Promise<{
  binaryPath: string;
  logPath: string;
  failMarkerPath: string;
}> {
  const binaryPath = path.join(dir, "fake-caddy.sh");
  const logPath = path.join(dir, "caddy.log");
  const failMarkerPath = path.join(dir, "reload.failed");
  const script = `#!/bin/sh
cmd="$1"
shift

if [ -n "$SELFLIFY_TEST_CADDY_LOG" ]; then
  echo "$cmd $*" >> "$SELFLIFY_TEST_CADDY_LOG"
fi

if [ "$cmd" = "validate" ]; then
  exit 0
fi

if [ "$cmd" = "reload" ]; then
  if [ "$SELFLIFY_TEST_FAIL_RELOAD" = "1" ] && [ ! -f "$SELFLIFY_TEST_FAIL_MARKER" ]; then
    touch "$SELFLIFY_TEST_FAIL_MARKER"
    exit 1
  fi

  exit 0
fi

if [ "$cmd" = "hash-password" ]; then
  printf '%s\\n' "hashed-password"
  exit 0
fi

exit 0
`;

  await fs.writeFile(binaryPath, script, { encoding: "utf8", mode: 0o755 });
  await fs.chmod(binaryPath, 0o755);

  return {
    binaryPath,
    logPath,
    failMarkerPath,
  };
}

function applyTestEnv(options: {
  configPath: string;
  caddyConfigPath: string;
  caddyBinaryPath: string;
  backupRoot: string;
  logPath: string;
  failMarkerPath: string;
  failReload?: boolean;
}) {
  process.env = {
    ...originalEnv,
    NODE_ENV: "production",
    SELFLIFY_DEV_MODE: "0",
    SELFLIFY_CONFIG_PATH: options.configPath,
    SELFLIFY_CADDY_CONFIG_PATH: options.caddyConfigPath,
    SELFLIFY_CADDY_BIN: options.caddyBinaryPath,
    SELFLIFY_CADDY_ADMIN_ADDRESS: "http://caddy-test:2019",
    SELFLIFY_BACKUP_ROOT: options.backupRoot,
    SELFLIFY_SKIP_CADDY_RELOAD: "0",
    SELFLIFY_TEST_CADDY_LOG: options.logPath,
    SELFLIFY_TEST_FAIL_MARKER: options.failMarkerPath,
    SELFLIFY_TEST_FAIL_RELOAD: options.failReload ? "1" : "0",
  };
}

function createSiteConfigPaths(root: string) {
  return {
    configPath: path.join(root, "selflify.config.json"),
    caddyConfigPath: path.join(root, "Caddyfile"),
    previewRoot: path.join(root, "var-www"),
    backupRoot: path.join(root, "backups"),
  };
}

afterEach(async () => {
  process.env = { ...originalEnv };
  vi.unstubAllGlobals();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe.sequential("runConfigOperation", () => {
  it("applies a successful config mutation and increments revision", async () => {
    const root = await makeTempDir();
    const fakeCaddy = await writeFakeCaddyBinary(root);
    const paths = createSiteConfigPaths(root);

    applyTestEnv({
      ...paths,
      caddyBinaryPath: fakeCaddy.binaryPath,
      logPath: fakeCaddy.logPath,
      failMarkerPath: fakeCaddy.failMarkerPath,
    });

    const config = createDefaultConfig();
    config.server.previewRootDir = paths.previewRoot;
    config.server.orphanedRootDir = path.join(paths.previewRoot, ".orphaned-sites");
    config.server.caddyConfigPath = paths.caddyConfigPath;
    config.server.caddyBinaryPath = fakeCaddy.binaryPath;
    config.server.caddyAdminAddress = "http://caddy-test:2019";
    await writeSelflifyConfig(config);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("", {
          status: 200,
        }),
      ),
    );

    await runConfigOperation({
      label: "save-settings",
      expectedRevision: 0,
      mutate: async (draft) => {
        draft.server.domain = "preview.example.dev";
        return { config: draft, result: null };
      },
    });

    const persisted = await readSelflifyConfig();
    const caddyLog = await fs.readFile(fakeCaddy.logPath, "utf8");

    expect(persisted.configRevision).toBe(1);
    expect(persisted.server.domain).toBe("preview.example.dev");
    expect(persisted.operations.lastStatus).toBe("success");
    expect(caddyLog).toContain("validate");
    expect(caddyLog).not.toContain("reload");
  });

  it("applies response headers only to the selected site and rolls back a failed reset", async () => {
    const root = await makeTempDir();
    const fakeCaddy = await writeFakeCaddyBinary(root);
    const paths = createSiteConfigPaths(root);
    applyTestEnv({ ...paths, ...fakeCaddy, caddyBinaryPath: fakeCaddy.binaryPath });
    const config = createDefaultConfig();
    config.sites = ["app", "other"].map((slug) =>
      siteConfigSchema.parse({
        slug,
        name: slug,
        mainBranch: "stable",
        stableAlias: slug === "app" ? "example.org" : null,
        createdAt: config.updatedAt,
        updatedAt: config.updatedAt,
      }),
    );
    await writeSelflifyConfig(config);
    const reload = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", reload);

    const rules = [{ name: "X-Site", value: "site value", scope: "stable" as const }];
    await updateSiteResponseHeaders("app", rules, 0);
    const saved = await readSelflifyConfig();
    expect(saved.configRevision).toBe(1);
    expect(saved.sites[0].responseHeaders).toEqual(rules);
    expect(saved.sites[1]).toEqual(config.sites[1]);
    const rendered = await fs.readFile(paths.caddyConfigPath, "utf8");
    expect(rendered.match(/>X-Site `site value`/g)).toHaveLength(2);
    expect(reload).toHaveBeenCalledOnce();

    await expect(updateSiteResponseHeaders("app", [], 0)).rejects.toBeInstanceOf(
      ConfigConflictError,
    );
    reload.mockResolvedValueOnce(new Response("reload failed", { status: 500 }));
    await expect(updateSiteResponseHeaders("app", [], 1)).rejects.toThrow("reload failed");
    expect((await readSelflifyConfig()).sites[0].responseHeaders).toEqual(rules);
    expect(await fs.readFile(paths.caddyConfigPath, "utf8")).toBe(rendered);

    await updateSiteResponseHeaders("app", [], 1);
    expect((await readSelflifyConfig()).sites[0].responseHeaders).toBeUndefined();
    expect(await fs.readFile(paths.caddyConfigPath, "utf8")).not.toContain("X-Site");
  });

  it("checks revisions, rejects conflicting rules and rolls back CSP changes on reload failure", async () => {
    const root = await makeTempDir();
    const fakeCaddy = await writeFakeCaddyBinary(root);
    const paths = createSiteConfigPaths(root);
    applyTestEnv({ ...paths, ...fakeCaddy, caddyBinaryPath: fakeCaddy.binaryPath });
    const config = createDefaultConfig();
    config.sites = ["app", "other"].map((slug) =>
      siteConfigSchema.parse({
        slug,
        name: slug,
        mainBranch: "stable",
        createdAt: config.updatedAt,
        updatedAt: config.updatedAt,
      }),
    );
    await writeSelflifyConfig(config);
    const reload = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", reload);

    const csp = {
      defaultPolicy: "default-src 'self'",
      routes: [{ path: "/signin", policy: "script-src 'nonce-CSP_NONCE'" }],
      nonce: { header: "X-Site-Nonce", files: ["/index.html"] },
    };
    await updateSiteCsp("app", csp, 0);
    const saved = await readSelflifyConfig();
    expect(saved.configRevision).toBe(1);
    expect(saved.sites[0].csp).toEqual(csp);
    expect(saved.sites[1]).toEqual(config.sites[1]);
    const rendered = await fs.readFile(paths.caddyConfigPath, "utf8");
    expect(rendered.match(/selflify_csp \{/g)).toHaveLength(2);
    expect(rendered).toContain("nonce X-Site-Nonce /index.html");

    await expect(updateSiteCsp("app", null, 0)).rejects.toBeInstanceOf(ConfigConflictError);
    const rules = [{ name: "x-site-nonce", scope: "all" as const, value: null }];
    await expect(updateSiteResponseHeaders("app", rules, 1)).rejects.toThrow("Response headers");
    expect(reload).toHaveBeenCalledOnce();
    reload.mockResolvedValueOnce(new Response("reload failed", { status: 500 }));
    await expect(updateSiteCsp("app", null, 1)).rejects.toThrow("reload failed");
    expect((await readSelflifyConfig()).sites[0].csp).toEqual(csp);
    expect(await fs.readFile(paths.caddyConfigPath, "utf8")).toBe(rendered);

    await updateSiteCsp("app", null, 1);
    expect((await readSelflifyConfig()).sites[0].csp).toBeUndefined();
    expect(await fs.readFile(paths.caddyConfigPath, "utf8")).not.toContain("selflify_csp");
    await updateSiteResponseHeaders("app", rules, 2);
    await expect(updateSiteCsp("app", csp, 3)).rejects.toThrow("Response headers");
  });

  it("rejects stale revisions with a conflict error", async () => {
    const root = await makeTempDir();
    const fakeCaddy = await writeFakeCaddyBinary(root);
    const paths = createSiteConfigPaths(root);

    applyTestEnv({
      ...paths,
      caddyBinaryPath: fakeCaddy.binaryPath,
      logPath: fakeCaddy.logPath,
      failMarkerPath: fakeCaddy.failMarkerPath,
    });

    const config = createDefaultConfig();
    config.configRevision = 2;
    config.server.caddyConfigPath = paths.caddyConfigPath;
    config.server.caddyBinaryPath = fakeCaddy.binaryPath;
    await writeSelflifyConfig(config);

    await expect(
      runConfigOperation({
        label: "save-settings",
        expectedRevision: 1,
        mutate: async (draft) => ({ config: draft, result: null }),
      }),
    ).rejects.toBeInstanceOf(ConfigConflictError);
  });

  it("rolls back config, caddyfile and filesystem changes when reload fails", async () => {
    const root = await makeTempDir();
    const fakeCaddy = await writeFakeCaddyBinary(root);
    const paths = createSiteConfigPaths(root);

    applyTestEnv({
      ...paths,
      caddyBinaryPath: fakeCaddy.binaryPath,
      logPath: fakeCaddy.logPath,
      failMarkerPath: fakeCaddy.failMarkerPath,
      failReload: true,
    });

    const config = createDefaultConfig();
    config.server.previewRootDir = paths.previewRoot;
    config.server.orphanedRootDir = path.join(paths.previewRoot, ".orphaned-sites");
    config.server.caddyConfigPath = paths.caddyConfigPath;
    config.server.caddyBinaryPath = fakeCaddy.binaryPath;
    config.server.caddyAdminAddress = "http://caddy-test:2019";

    await writeSelflifyConfig(config);
    await fs.writeFile(paths.caddyConfigPath, "original caddyfile\n", "utf8");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("reload failed", {
          status: 500,
          statusText: "Internal Server Error",
        }),
      ),
    );

    const site = {
      slug: "app",
      name: "App",
      mainBranch: "stable",
      stableAlias: null,
      stableAliasAutoTls: false,
      stableAliasUseCloudflare: true,
      previewAuth: {
        enabled: false,
        login: null,
        passwordHash: null,
      },
      createdAt: "2026-03-26T18:00:00.000Z",
      updatedAt: "2026-03-26T18:00:00.000Z",
    };

    await expect(
      runConfigOperation({
        label: "create-site:app",
        expectedRevision: 0,
        mutate: async (draft) => {
          draft.sites.push(site);
          return { config: draft, result: null };
        },
        beforePersist: async (draft) => {
          await ensureSiteDirectories(draft, site);
        },
        rollbackBeforePersist: async (draft) => {
          await removeSiteDirectory(draft, site);
        },
      }),
    ).rejects.toThrow();

    const persisted = await readSelflifyConfig();
    const restoredCaddy = await fs.readFile(paths.caddyConfigPath, "utf8");
    const siteDir = path.join(paths.previewRoot, site.slug);
    const backupDirs = await Promise.all([
      fs.readdir(path.join(paths.backupRoot, "config")),
      fs.readdir(path.join(paths.backupRoot, "caddy")),
    ]);

    await expect(fs.access(siteDir)).rejects.toThrow();
    expect(persisted.configRevision).toBe(0);
    expect(persisted.sites).toHaveLength(0);
    expect(persisted.operations.lastStatus).toBe("failed");
    expect(persisted.operations.lastOperationLabel).toBe("create-site:app");
    expect(restoredCaddy).toBe("original caddyfile\n");
    expect(backupDirs[0].length).toBeGreaterThan(0);
    expect(backupDirs[1].length).toBeGreaterThan(0);
  });
});
