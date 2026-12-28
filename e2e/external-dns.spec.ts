import { mkdir, readFile, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { attachRuntimeErrorTracker } from "./support/runtime-errors";

test("external DNS keeps legacy previews and adds flat sites without a Cloudflare token", async ({
  page,
}) => {
  const errors = attachRuntimeErrorTracker(page);
  const runtime = ".tmp/playwright-runtime";
  const mapping: Record<string, unknown> = {};
  await mkdir(`${runtime}/acme-dns/caddy`, { recursive: true });
  for (const [site, domain] of [
    ["root", "example.dev"],
    ["app", "app.example.dev"],
  ]) {
    const file = `caddy/${site}.json`;
    mapping[`*.${domain}`] = {
      challenge: `_acme-challenge.${domain}`,
      target: `${site}.acme.example.dev`,
      credentials_file: file,
    };
    await writeFile(
      `${runtime}/acme-dns/${file}`,
      JSON.stringify({
        username: "fixture",
        password: "fixture-secret",
        subdomain: site,
        server_url: "http://acme-dns:8080",
      }),
    );
  }
  await writeFile(`${runtime}/acme-dns/mapping.json`, JSON.stringify(mapping));
  await page.goto("/setup");
  await page.locator("#setup-login").fill("owner");
  await page.locator("#setup-password").fill("supersecret123");
  await page.locator("#setup-password-confirm").fill("supersecret123");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.locator("#setup-domain").fill("example.dev");
  await page.locator("#setup-server-ip").fill("203.0.113.10");
  await page.locator("#setup-caddy-contact-email").fill("ops@example.dev");
  await page.locator("#dns-provider").selectOption("external");
  await expect(page.locator("#setup-cloudflare-api-token")).toHaveCount(0);
  await expect(page.locator("#certificate-validation")).toHaveValue("acme-dns");
  await expect(page.locator("#defaultPreviewUrlFormat")).toHaveValue("flat");
  await page.getByRole("button", { name: "Finish setup" }).click();
  await page.locator("#login-form-login").fill("owner");
  await page.locator("#login-form-password").fill("supersecret123");
  await page.getByRole("button", { name: "Sign in" }).click();

  for (const slug of ["app", "docs"]) {
    await page.getByRole("button", { name: "Create site" }).click();
    await page.locator("#create-site-slug").fill(slug);
    await page.locator("#create-site-name").fill(slug);
    await expect(page.locator("#previewUrlFormat")).toHaveValue("flat");
    if (slug === "app") await page.locator("#previewUrlFormat").selectOption("legacy");
    await page.getByRole("dialog").getByRole("button", { name: "Create site" }).click();
    await expect(page.locator(`a[href="/sites/${slug}"]`).first()).toBeVisible();
  }
  const caddy = await readFile(`${runtime}/Caddyfile`, "utf8");
  expect(caddy).toContain("*.app.example.dev {");
  expect(caddy).toContain("--docs");
  expect(caddy).not.toContain("*.docs.example.dev {");
  expect(caddy).not.toMatch(/cloudflare|fixture-secret/);
  await page.goto("/sites/app?view=configuration");
  await expect(page.locator("#previewUrlFormat")).toHaveValue("legacy");
  await page.goto("/settings");
  await expect(page.locator("#dns-provider")).toHaveValue("external");
  await expect(page.getByText("Cloudflare DNS records")).toHaveCount(0);
  await page.locator("#certificate-validation").selectOption("http-01");
  await page.getByRole("button", { name: "Save infrastructure" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Save infrastructure" }).click();
  await expect
    .poll(async () => readFile(`${runtime}/Caddyfile`, "utf8"))
    .toContain("on_demand_tls");
  await page.goto("/sites/app?view=configuration");
  await expect(page.locator("#previewUrlFormat")).toHaveValue("legacy");
  await page.locator("#previewUrlFormat").selectOption("flat");
  await page
    .locator("form:has(#previewUrlFormat)")
    .getByRole("button", { name: "Save", exact: true })
    .click();
  await expect.poll(async () => readFile(`${runtime}/Caddyfile`, "utf8")).toContain("--app");
  await page.reload();
  await expect(page.locator("#previewUrlFormat")).toHaveValue("flat");
  await errors.assertClean();
});
