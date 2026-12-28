import { z } from "zod";

import type { SelflifyConfig, SiteConfig } from "@/lib/config/schema";

export const previewFormatSchema = z.enum(["legacy", "flat"]);
export const dnsProviderSchema = z.enum(["cloudflare", "external"]);
export const certificateValidationSchema = z.enum(["cloudflare", "acme-dns", "http-01"]);
export type PreviewFormat = z.infer<typeof previewFormatSchema>;
export type DnsProvider = z.infer<typeof dnsProviderSchema>;
export type CertificateValidation = z.infer<typeof certificateValidationSchema>;

export interface RoutingSettings {
  dnsProvider?: DnsProvider;
  certificateValidation?: CertificateValidation;
  defaultPreviewUrlFormat?: PreviewFormat;
}

export function routingSettings(server: RoutingSettings) {
  const dnsProvider = server.dnsProvider ?? "cloudflare";
  const external = dnsProvider === "external";
  return {
    dnsProvider,
    certificateValidation: server.certificateValidation ?? (external ? "acme-dns" : "cloudflare"),
    defaultPreviewUrlFormat: server.defaultPreviewUrlFormat ?? (external ? "flat" : "legacy"),
  } as const;
}

export function managesDns(config: SelflifyConfig) {
  return config.server.dnsProvider !== "external";
}

type PreviewSite = Pick<SiteConfig, "slug" | "mainBranch" | "previewUrlFormat">;

export function deployHostname(domain: string, site: PreviewSite, deploy: string) {
  const suffix = `${site.slug}.${domain}`;
  if (deploy === site.mainBranch) return suffix;
  return `${deploy}${site.previewUrlFormat === "flat" ? "--" : "."}${suffix}`;
}

export function maxFlatDeployLength(slug: string, domain: string) {
  return Math.min(63, 252 - domain.length) - slug.length - 2;
}

export function assertRouting(config: SelflifyConfig) {
  const { domain } = config.server;
  const { certificateValidation } = routingSettings(config.server);
  if (!managesDns(config) && certificateValidation === "cloudflare") {
    throw new Error("Choose ACME-DNS or HTTP-01 for external DNS.");
  }
  for (const site of config.sites) {
    if (site.previewUrlFormat !== "flat") continue;
    if (site.slug.includes("--") || maxFlatDeployLength(site.slug, domain) < 1) {
      throw new Error("Flat previews need a shorter site slug without consecutive dashes.");
    }
    const suffix = `--${site.slug}.${domain}`;
    for (const entry of config.sites) {
      for (const host of [`${entry.slug}.${domain}`, entry.stableAlias]) {
        if (host?.endsWith(suffix) && !host.slice(0, -suffix.length).includes(".")) {
          throw new Error(`${host} conflicts with the flat preview addresses of ${site.slug}.`);
        }
      }
    }
  }
}
