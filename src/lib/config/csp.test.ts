import { describe, expect, it } from "vitest";

import { siteCspSchema } from "@/lib/config/csp";
import { siteConfigSchema } from "@/lib/config/schema";

const rule = { path: "/signin", policy: "default-src 'self'" };
const nonce = { files: ["index.html", "/other/entry.js"] };
const policy = "script-src 'nonce-CSP_NONCE'; style-src 'self' 'nonce-CSP_NONCE'";
const site = {
  slug: "app",
  name: "App",
  mainBranch: "stable",
  createdAt: "2026-03-26T18:00:00.000Z",
  updatedAt: "2026-03-26T18:00:00.000Z",
};

describe("site CSP", () => {
  it("preserves old configurations and supports independent policies and nonce settings", () => {
    expect(siteConfigSchema.parse(site).csp).toBeUndefined();
    expect(siteCspSchema.parse({ defaultPolicy: rule.policy }).routes).toEqual([]);
    expect(siteCspSchema.parse({ nonce }).nonce).toEqual({
      files: ["/index.html", "/other/entry.js"],
      header: "X-CSP-Nonce",
    });
    const routes = [rule, { path: "/account/*", policy }, { path: "/", policy }];
    expect(siteCspSchema.parse({ routes, nonce }).routes).toEqual(routes);
  });

  it("expands bare markers in default and route policies and preserves standard nonce sources", () => {
    const saved = siteCspSchema.parse({
      defaultPolicy: "default-src 'self'; script-src CSP_NONCE; style-src 'self' 'CSP_NONCE'",
      routes: [
        { path: "/signin", policy: "script-src-elem 'nonce-CSP_NONCE'; style-src-elem CSP_NONCE" },
      ],
      nonce,
    });
    expect(saved.defaultPolicy).toBe("default-src 'self'; " + policy);
    expect(saved.routes[0].policy).toBe(
      "script-src-elem 'nonce-CSP_NONCE'; style-src-elem 'nonce-CSP_NONCE'",
    );
    expect(siteCspSchema.parse(saved)).toEqual(saved);
  });

  it("retains paused rules when both switches are off", () => {
    const paused = { headerEnabled: false, defaultPolicy: policy, routes: [rule] };
    expect(siteCspSchema.parse(paused)).toEqual(paused);
    expect(siteCspSchema.safeParse({ ...paused, headerEnabled: true }).success).toBe(false);
  });

  it.each([
    {},
    { defaultPolicy: "script-src CSP_NONCE" },
    { defaultPolicy: "report-uri CSP_NONCE", nonce },
    { defaultPolicy: "script-src https://host.example/CSP_NONCE", nonce },
    { routes: [rule, rule] },
    { routes: Array.from({ length: 33 }, (_, i) => ({ ...rule, path: "/" + i })) },
    { defaultPolicy: policy },
    { defaultPolicy: "report-uri /CSP_NONCE", nonce },
    { defaultPolicy: "script-src 'self'\r\nX-Header: test" },
    { defaultPolicy: "script-src {env.KEY}" },
    { routes: [{ ...rule, policy: "unsafe`" }] },
    { nonce: { files: [] } },
    { nonce: { files: ["index.html", "/index.html"] } },
    { nonce: { files: ["../index.html"] } },
    { nonce: { files: ["/.selflify/current/index.html"] } },
    { nonce: { files: ["*.html"] } },
    { nonce: { files: ["/index.html\nx"] } },
    { nonce: { ...nonce, header: "Bad Value" } },
    { nonce: { ...nonce, header: "Transfer-Encoding" } },
    { nonce: { ...nonce, header: "Content-security-policy" } },
    { nonce: { ...nonce, header: "Cache-Control" } },
  ])("rejects invalid policies or nonce configuration %#", (value) => {
    expect(siteCspSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    "signin",
    "/s*",
    "/*",
    "/../x",
    "/x//y",
    "/x?y",
    "/x#y",
    "/x\ny",
    "/{env.KEY}",
    "/__preview_commit__/x",
  ])("rejects invalid or reserved paths %j", (path) => {
    expect(siteCspSchema.safeParse({ routes: [{ ...rule, path }] }).success).toBe(false);
  });

  it.each(["X-CsP-NonCe", "content-security-policy"])("rejects a conflicting header %s", (name) => {
    const responseHeaders = [{ name, scope: "preview", value: null }];
    expect(siteConfigSchema.safeParse({ ...site, responseHeaders }).success).toBe(true);
    expect(
      siteConfigSchema.safeParse({
        ...site,
        responseHeaders,
        csp: { nonce, defaultPolicy: policy },
      }).success,
    ).toBe(false);
  });
});
