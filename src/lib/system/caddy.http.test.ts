import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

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
      { host: "pr-123--flat-site.example.test", directory: "flat-site/pr-123", protected: false },
      {
        host: "other--private-flat.example.test",
        directory: "private-flat/other",
        protected: true,
      },
      { host: "branch.app.example.test", directory: "app/branch", protected: false },
      { host: "app.example.test", directory: "app/stable", protected: false },
      { host: "alias.example.test", directory: "app/stable", protected: false },
      { host: "branch.private.example.test", directory: "private/branch", protected: true },
    ];

    const template = '<script nonce="CSP_NONCE"></script><style nonce="CSP_NONCE"></style>';
    const frontendHtml = `<!doctype html><meta http-equiv="Content-Security-Policy" content="script-src 'nonce-CSP_NONCE'">
<script nonce="CSP_NONCE">document.title = "trusted"</script><script>document.title = "untrusted"</script>`;
    const longFile = "a".repeat(32764) + "CSP_NONCECSP_NONCE{{.Host}}CSP_N";
    const signInPolicy = "script-src 'nonce-CSP_NONCE'; style-src 'nonce-CSP_NONCE'";
    const defaultPolicy = "default-src 'self'";

    function request(
      host: string,
      urlPath: string,
      authenticated = false,
      extra: Record<string, string> = {},
    ) {
      return new Promise<Response>((resolve, reject) => {
        const req = http.get(
          `${origin}${urlPath}`,
          {
            headers: {
              Host: host,
              ...extra,
              ...(authenticated ? { Authorization: authorization } : {}),
            },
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
      for (const deploy of ["stable", "branch"]) {
        const root = path.join(tempDir, "sites/secure", deploy, ".selflify/current");
        await fs.mkdir(path.join(root, "__preview_commit__"), { recursive: true });
        await fs.writeFile(path.join(root, "__preview_commit__", sha), "CSP_NONCE");
        await fs.writeFile(path.join(root, "index.html"), template);
        await fs.writeFile(path.join(root, "app.js"), "CSP_NONCE");
        await fs.writeFile(path.join(root, "selected.js"), longFile);
        await fs.mkdir(path.join(root, "docs"));
        await fs.writeFile(path.join(root, "docs/index.html"), template);
        await fs.mkdir(path.join(root, "notes"));
        await fs.writeFile(path.join(root, "notes/index.txt"), "CSP_NONCE");
      }
      config.sites.push({
        ...config.sites[1],
        slug: "secure",
        stableAlias: "secure-alias.example.test",
        responseHeaders: [{ name: "Cache-Control", value: "public", scope: "all" }],
        csp: {
          defaultPolicy,
          routes: [
            { path: "/signin", policy: signInPolicy },
            { path: "/shorthand", policy: "script-src CSP_NONCE; style-src CSP_NONCE" },
            { path: "/account/*", policy: "script-src 'self'" },
            { path: "/account/edit/*", policy: "script-src 'none'" },
            { path: "/account/edit/me", policy: signInPolicy },
          ],
          nonce: {
            header: "X-App-Nonce",
            files: ["/index.html", "/docs/index.html", "/notes/index.html", "/selected.js"],
          },
        },
      });
      for (const slug of ["frontend", "paused"]) {
        const root = path.join(tempDir, "sites", slug, "stable");
        await fs.mkdir(root, { recursive: true });
        await fs.writeFile(path.join(root, "index.html"), frontendHtml);
        await fs.writeFile(path.join(root, "app.js"), "CSP_NONCE");
        config.sites.push({
          ...config.sites[0],
          slug,
          stableAlias: null,
          responseHeaders: [],
          csp: {
            ...(slug === "paused" && { headerEnabled: false, defaultPolicy }),
            routes: slug === "paused" ? [{ path: "/signin", policy: signInPolicy }] : [],
            nonce: { header: "X-CSP-Nonce", files: ["/index.html"] },
          },
        });
      }
      config.sites.push(
        { ...config.sites[0], slug: "flat-site", previewUrlFormat: "flat", stableAlias: null },
        { ...config.sites[1], slug: "private-flat", previewUrlFormat: "flat", stableAlias: null },
      );
      const releaseId = "cccccccc-cccc-4ccc-accc-cccccccccccc";
      config.sites.push({
        ...config.sites[0],
        slug: "proxy",
        csp: {
          routes: [{ path: "/signin", policy: signInPolicy }],
          nonce: { header: "X-CSP-Nonce", files: ["/index.html"] },
        },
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
      config.sites.push({
        ...config.sites.at(-1)!,
        slug: "frontend-proxy",
        stableAlias: null,
        csp: { routes: [], nonce: { header: "X-App-Nonce", files: ["/index.html"] } },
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
    header Content-Security-Policy "frame-ancestors 'none'"
    respond /signin "{http.request.header.X-CSP-Nonce} CSP_NONCE"
    respond /unmatched "upstream:{http.request.header.X-CSP-Nonce}"
    respond "container"
}
`;
      await fs.writeFile(path.join(tempDir, "Caddyfile"), rendered + upstream);
      // Exercise the same custom Caddy binary used in production.
      const image =
        process.env.SELFLIFY_TEST_CADDY_IMAGE ||
        (await exec("docker", ["build", "-q", "-f", "docker/caddy/Dockerfile", "."])).stdout.trim();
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
        image,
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
    }, 20 * 60_000); // A cold xcaddy build downloads and compiles the full dependency tree.

    afterAll(async () => {
      if (containerId) await exec("docker", ["stop", "-t", "1", containerId]);
      if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    it.each([
      { host: "app.example.test", preview: false },
      { host: "alias.example.test", preview: false },
      { host: "pr-123--flat-site.example.test", preview: true },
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

    it.each(["secure.example.test", "secure-alias.example.test", "branch.secure.example.test"])(
      "uses the original route and the resolved file for %s",
      async (host) => {
        const seen = new Set<string>();
        for (const [url, policy] of [
          ["/signin?next=/", signInPolicy],
          ["/signin", signInPolicy],
          ["/shorthand", signInPolicy],
          ["/signin/other", defaultPolicy],
          ["/", defaultPolicy],
          ["/index.html", defaultPolicy],
          ["/docs/", defaultPolicy],
          ["/account/profile", "script-src 'self'"],
          ["/account/edit/name", "script-src 'none'"],
          ["/account/edit/me", signInPolicy],
        ]) {
          const response = await request(host, url, true, {
            Range: "bytes=0-4",
            "If-None-Match": "*",
            "X-App-Nonce": "client",
          });
          expect(response.status).toBe(200);
          const nonce = response.headers.get("x-app-nonce")!;
          expect(nonce).toMatch(/^[a-zA-Z0-9+/]{24}$/);
          expect(seen.has(nonce)).toBe(false);
          seen.add(nonce);
          expect(response.headers.has("x-csp-nonce")).toBe(false);
          expect(response.headers.get("content-security-policy")).toBe(
            policy.replaceAll("CSP_NONCE", nonce),
          );
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          expect(response.headers.has("etag")).toBe(false);
          expect(response.headers.has("last-modified")).toBe(false);
          expect(await response.text()).toBe(template.replaceAll("CSP_NONCE", nonce));
        }
        const js = await request(host, "/app.js", true);
        expect(js.headers.get("cache-control")).toBe("public");
        expect(js.headers.has("x-app-nonce")).toBe(false);
        expect(await js.text()).toBe("CSP_NONCE");
        const text = await request(host, "/notes/", true);
        expect(text.headers.has("x-app-nonce")).toBe(false);
        expect(await text.text()).toBe("CSP_NONCE");
        const marker = await request(host, markerPath, true);
        expect(marker.headers.has("content-security-policy")).toBe(false);
        expect(marker.headers.has("x-app-nonce")).toBe(false);
        expect(await marker.text()).toBe("CSP_NONCE");
      },
    );

    it.each(["frontend.example.test", "paused.example.test"])(
      "leaves CSP in the frontend and replaces the same nonce in meta and script on %s",
      async (host) => {
        let previous = "";
        for (const url of ["/", "/signin", "/signin"]) {
          const response = await request(host, url);
          expect(response.status).toBe(200);
          expect(response.headers.has("content-security-policy")).toBe(false);
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          const nonce = response.headers.get("x-csp-nonce")!;
          expect(nonce).toMatch(/^[a-zA-Z0-9+/]{24}$/);
          expect(nonce).not.toBe(previous);
          expect(await response.text()).toBe(frontendHtml.replaceAll("CSP_NONCE", nonce));
          previous = nonce;
        }
        const js = await request(host, "/app.js");
        expect(js.headers.has("content-security-policy")).toBe(false);
        expect(js.headers.has("x-csp-nonce")).toBe(false);
        expect(js.headers.get("cache-control")).toContain("immutable");
        expect(await js.text()).toBe("CSP_NONCE");
      },
    );

    it("lets a container own the policy while supplying a fresh nonce", async () => {
      const response = await request("frontend-proxy.example.test", "/signin", false, {
        "X-CSP-Nonce": "client",
      });
      const nonce = response.headers.get("x-app-nonce")!;
      expect(nonce).toMatch(/^[a-zA-Z0-9+/]{24}$/);
      expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(await response.text()).toBe(`${nonce} CSP_NONCE`);
    });

    it("replaces markers across chunks before compression and preserves literal template syntax", async () => {
      const host = "branch.secure.example.test";
      expect((await request(host, "/signin")).status).toBe(401);
      const response = await request(host, "/selected.js", true, { "Accept-Encoding": "gzip" });
      expect(response.headers.get("content-encoding")).toBe("gzip");
      const nonce = response.headers.get("x-app-nonce")!;
      const body = gunzipSync(Buffer.from(await response.arrayBuffer())).toString();
      expect(body).toBe(longFile.replaceAll("CSP_NONCE", nonce));
      expect(
        await fs.readFile(
          path.join(tempDir, "sites/secure/branch/.selflify/current/selected.js"),
          "utf8",
        ),
      ).toBe(longFile);
    });

    it("supplies the nonce to the container without rewriting dynamic content", async () => {
      const response = await request("proxy.example.test", "/signin", false, {
        "X-CSP-Nonce": "client",
      });
      const nonce = response.headers.get("x-csp-nonce")!;
      expect(nonce).toMatch(/^[a-zA-Z0-9+/]{24}$/);
      expect(response.headers.get("content-security-policy")).toBe(
        signInPolicy.replaceAll("CSP_NONCE", nonce),
      );
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).toBe(`${nonce} CSP_NONCE`);
      const other = await request("proxy.example.test", "/unmatched", false, {
        "X-CSP-Nonce": "client",
      });
      expect(other.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(await other.text()).toBe("upstream:");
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

    it("keeps unmatched hosts separate from protected and stable sites", async () => {
      expect((await request("pr-123--unknown.example.test", "/")).status).toBe(404);
      expect((await request("unknown.example.test", "/")).status).toBe(404);
      expect((await request("other--private-flat.example.test", "/")).status).toBe(401);
      expect(
        (await request("pr-123--flat-site.example.test", "/")).headers.get("referrer-policy"),
      ).toBe("no-referrer");
    });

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
