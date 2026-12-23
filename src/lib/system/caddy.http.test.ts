import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { hashSync } from "bcryptjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createDefaultConfig } from "@/lib/config/service";
import { containerHostname } from "@/lib/containers/schema";
import { commonResponseHeaders } from "@/lib/sites/headers";
import { generateCaddyfile } from "@/lib/system/caddy";

const exec = promisify(execFile);

// Opt in to the real Docker-backed HTTP regression suite:
// SELFLIFY_TEST_CADDY_HTTP=1 yarn test:run src/lib/system/caddy.http.test.ts
describe.skipIf(process.env.SELFLIFY_TEST_CADDY_HTTP !== "1")(
  "generated Caddy HTTP routing",
  () => {
    let tempDir: string;
    let containerId: string | undefined;
    let origin: string;
    const password = "local-preview-test";
    const authorization = `Basic ${Buffer.from(`preview-user:${password}`).toString("base64")}`;
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const markerPath = `/__preview_commit__/${sha}`;
    const hosts = [
      { host: "branch.app.example.test", directory: "app/branch", protected: false },
      { host: "app.example.test", directory: "app/stable", protected: false },
      { host: "alias.example.test", directory: "app/stable", protected: false },
      { host: "branch.private.example.test", directory: "private/branch", protected: true },
    ];

    function request(host: string, urlPath: string, authenticated = false) {
      return new Promise<Response>((resolve, reject) => {
        const req = http.get(
          `${origin}${urlPath}`,
          {
            headers: { Host: host, ...(authenticated ? { Authorization: authorization } : {}) },
            signal: AbortSignal.timeout(2000),
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.on("error", reject);
            response.on("end", () =>
              resolve(
                new Response(Buffer.concat(chunks), {
                  status: response.statusCode,
                  headers: response.headers as Record<string, string>,
                }),
              ),
            );
          },
        );
        req.on("error", reject);
      });
    }

    beforeAll(async () => {
      vi.stubEnv("SELFLIFY_DEV_MODE", "1");
      vi.stubEnv("SELFLIFY_MOCK_CLOUDFLARE", "1");
      vi.stubEnv("SELFLIFY_PREVIEW_ROOT", "/fixtures/sites");
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "selflify-caddy-http-"));
      for (const directory of new Set(hosts.map((host) => host.directory))) {
        const root = path.join(tempDir, "sites", directory);
        await fs.mkdir(path.join(root, "__preview_commit__"), { recursive: true });
        await fs.writeFile(path.join(root, "index.html"), `old build: ${directory}`);
        await fs.writeFile(path.join(root, "app.js"), "void 0");
      }
      const config = createDefaultConfig();
      config.server.domain = "example.test";
      config.server.serverIp = "";
      config.server.cloudflareApiToken = "";
      config.sites = ["app", "private"].map((slug) => ({
        slug,
        name: slug,
        mainBranch: "stable",
        stableAlias: slug === "app" ? "alias.example.test" : null,
        stableAliasAutoTls: true,
        stableAliasUseCloudflare: false,
        previewAuth: {
          enabled: slug === "private",
          login: "preview-user",
          passwordHash: hashSync(password, 4),
        },
        createdAt: "2026-10-13T00:00:00.000Z",
        updatedAt: "2026-10-13T00:00:00.000Z",
      }));
      config.sites[0].responseHeaders = [
        { name: "Cache-Control", value: "private, max-age=60", scope: "all" },
        {
          name: "Permissions-Policy",
          value: 'geolocation=(self "https://maps.test")',
          scope: "all",
        },
        { name: "X-Robots-Tag", value: null, scope: "stable" },
        { name: "Referrer-Policy", value: "no-referrer", scope: "preview" },
      ];
      const releaseId = "cccccccc-cccc-4ccc-accc-cccccccccccc";
      config.sites.push({
        ...config.sites[0],
        slug: "proxy",
        stableAlias: "proxy-alias.example.test",
        stableAliasAutoTls: false,
        responseHeaders: [
          { name: "X-Upstream", value: null, scope: "stable" },
          { name: "Cache-Control", value: "private", scope: "stable" },
        ],
        container: {
          repository: "registry.example.test/app",
          port: 8080,
          healthPath: "/",
          active: {
            id: releaseId,
            image: `registry.example.test/app@sha256:${"a".repeat(64)}`,
            port: 8080,
            healthPath: "/",
            publishedAt: "2026-10-13T00:00:00.000Z",
          },
        },
      });
      // Disable the admin listener and serve a local upstream for the generated reverse proxy.
      const rendered = generateCaddyfile(config).replace(
        /    admin [^\n]+ \{\n[^}]+\}/,
        "    admin off",
      );
      const upstream = `
:8080 {
    header X-Upstream original
    header Cache-Control public
    respond "container"
}
`;
      await fs.writeFile(path.join(tempDir, "Caddyfile"), rendered + upstream);
      const started = await exec("docker", [
        "run",
        "--rm",
        "-d",
        "-p",
        "127.0.0.1::80",
        "--add-host",
        `${containerHostname(releaseId)}:127.0.0.1`,
        "-v",
        `${tempDir}:/fixtures`,
        "caddy:2.10.2-alpine",
        "caddy",
        "run",
        "--config",
        "/fixtures/Caddyfile",
        "--adapter",
        "caddyfile",
      ]);
      containerId = started.stdout.trim();
      await vi.waitFor(
        async () => {
          const port = await exec("docker", ["port", containerId!, "80/tcp"]);
          const address = port.stdout.trim();
          if (!/^127\.0\.0\.1:\d+$/.test(address)) {
            throw new Error(`Caddy HTTP port is not ready: ${address}`);
          }
          origin = `http://${address}`;
          if ((await request("app.example.test", "/")).status !== 200) {
            throw new Error("Caddy is not serving the stable fixture yet");
          }
        },
        { timeout: 10000, interval: 100 },
      );
    }, 30000);

    afterAll(async () => {
      if (containerId) await exec("docker", ["stop", "-t", "1", containerId]);
      if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    it.each([
      { host: "app.example.test", preview: false },
      { host: "alias.example.test", preview: false },
      { host: "branch.app.example.test", preview: true },
    ])("applies response headers on $host", async ({ host, preview }) => {
      for (const url of ["/", "/app.js", "/spa/deep/link"]) {
        const { status, headers } = await request(host, url);
        expect(status).toBe(200);
        expect(headers.get("cache-control")).toBe("private, max-age=60");
        expect(headers.get("permissions-policy")).toBe('geolocation=(self "https://maps.test")');
        expect(headers.get("x-robots-tag")).toBe(
          preview ? commonResponseHeaders["X-Robots-Tag"] : null,
        );
        expect(headers.get("referrer-policy")).toBe(
          preview ? "no-referrer" : "strict-origin-when-cross-origin",
        );
      }
    });

    it("keeps other sites on the original defaults", async () => {
      const { headers } = await request("branch.private.example.test", "/", true);
      expect(headers.get("x-robots-tag")).toContain("noindex");
      expect(headers.get("cache-control")).toContain("no-store");
      expect(headers.has("permissions-policy")).toBe(false);
    });

    it.each(["proxy.example.test", "proxy-alias.example.test"])(
      "overrides and removes headers returned by the container on %s",
      async (host) => {
        const response = await request(host, "/");
        expect(await response.text()).toBe("container");
        expect(response.headers.has("x-upstream")).toBe(false);
        expect(response.headers.get("cache-control")).toBe("private");
      },
    );

    it.each(hosts)(
      "waits for the exact SHA on $host",
      async ({ host, directory, protected: authenticated }) => {
        const marker = path.join(tempDir, "sites", directory, "__preview_commit__", sha);
        await fs.rm(marker, { force: true });
        const missing = await request(host, markerPath, authenticated);
        expect(missing.status).toBe(404);
        expect(missing.headers.get("cache-control")).toBe("no-store");
        expect(missing.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await missing.text()).not.toContain("old build");

        await fs.writeFile(marker, "");
        const ready = await request(host, markerPath, authenticated);
        expect(ready.status).toBe(200);
        expect(ready.headers.get("cache-control")).toBe("no-store");
        expect(await ready.text()).toBe("");
        expect(ready.headers.get("x-content-type-options")).toBe("nosniff");

        const spa = await request(host, "/ordinary/spa/route", authenticated);
        expect(spa.status).toBe(200);
        expect(await spa.text()).toBe(`old build: ${directory}`);
      },
    );

    it("requires preview credentials for both missing and existing markers", async () => {
      const marker = path.join(tempDir, "sites/private/branch/__preview_commit__", sha);
      await fs.rm(marker, { force: true });
      const missing = await request("branch.private.example.test", markerPath);
      expect(missing.status).toBe(401);
      expect(missing.headers.get("cache-control")).toBe("no-store");
      await fs.writeFile(marker, "");
      const ready = await request("branch.private.example.test", markerPath);
      expect(ready.status).toBe(401);
      expect(ready.headers.get("cache-control")).toBe("no-store");
    });
    it("switches managed releases for stable, aliases and previews without exposing internal files", async () => {
      const id = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
      const nextId = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
      for (const directory of new Set(hosts.map((host) => host.directory))) {
        const managed = path.join(tempDir, "sites", directory, ".selflify");
        for (const release of [id, nextId]) {
          const dir = path.join(managed, "releases", release);
          await fs.mkdir(path.join(dir, "__preview_commit__"), { recursive: true });
          await fs.writeFile(path.join(dir, "index.html"), `managed:${release}`);
          await fs.writeFile(path.join(dir, "__preview_commit__", sha), "managed-marker");
        }
        await fs.symlink(`releases/${id}`, path.join(managed, "current"));
      }
      for (const { host, protected: authenticated } of hosts) {
        expect(await (await request(host, "/", authenticated)).text()).toBe(`managed:${id}`);
        expect(await (await request(host, "/spa/deep/link", authenticated)).text()).toBe(
          `managed:${id}`,
        );
        expect(await (await request(host, markerPath, authenticated)).text()).toBe(
          "managed-marker",
        );
        expect(
          (await request(host, `/.selflify/releases/${id}/index.html`, authenticated)).status,
        ).toBe(404);
      }
      for (const directory of new Set(hosts.map((host) => host.directory))) {
        const managed = `/fixtures/sites/${directory}/.selflify`;
        await exec("docker", ["exec", containerId!, "ln", "-s", `releases/${nextId}`, `${managed}/next`]);
        await exec("docker", ["exec", containerId!, "mv", "-Tf", `${managed}/next`, `${managed}/current`]);
      }
      for (const { host, protected: authenticated } of hosts) {
        expect(await (await request(host, "/", authenticated)).text()).toBe(`managed:${nextId}`);
      }
    });
  },
);
