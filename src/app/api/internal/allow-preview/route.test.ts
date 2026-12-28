import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDefaultConfig } from "@/lib/config/service";
import { siteConfigSchema } from "@/lib/config/schema";
import { GET } from "./route";

it("permits HTTP-01 only for existing deployments in their configured address format", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "selflify-allow-"));
  const file = path.join(root, "config.json");
  vi.stubEnv("SELFLIFY_CONFIG_PATH", file);
  vi.stubEnv("SELFLIFY_PREVIEW_ROOT", root);
  try {
    const config = createDefaultConfig();
    config.server.domain = "example.dev";
    config.server.dnsProvider = "external";
    config.server.certificateValidation = "http-01";
    for (const slug of ["legacy", "flat"]) {
      config.sites.push(
        siteConfigSchema.parse({
          name: slug,
          slug,
          mainBranch: "main",
          previewUrlFormat: slug,
          createdAt: config.updatedAt,
          updatedAt: config.updatedAt,
        }),
      );
      for (const dir of ["main", "pr-1"])
        await fs.mkdir(path.join(root, slug, dir), { recursive: true });
    }
    await fs.writeFile(file, JSON.stringify(config));
    const status = async (domain: string) =>
      (await GET(new Request(`http://panel/api/internal/allow-preview?domain=${domain}`))).status;
    expect(await status("pr-1--flat.example.dev")).toBe(204);
    expect(await status("pr-1.legacy.example.dev")).toBe(204);
    for (const host of [
      "main--flat",
      "pr-1--legacy",
      "pr-1.flat",
      "pr-2--flat",
      "nested.pr-1--flat",
      "pr-1--unknown",
    ]) {
      expect(await status(`${host}.example.dev`)).toBe(403);
    }
    config.server.certificateValidation = "acme-dns";
    await fs.writeFile(file, JSON.stringify(config));
    expect(await status("pr-1--flat.example.dev")).toBe(403);
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});
