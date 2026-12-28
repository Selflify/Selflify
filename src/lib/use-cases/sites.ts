import { assertRouting, managesDns, routingSettings, type PreviewFormat } from "@/lib/config/routing";
import crypto from "node:crypto";
import { siteCspSchema, type SiteCsp } from "@/lib/config/csp";
import { responseHeadersSchema, type ResponseHeader } from "@/lib/config/response-headers";
import { getDeploymentSiteId } from "@/lib/deploy/permissions";
import { siteConfigSchema, type SiteConfig } from "@/lib/config/schema";
import {
  ConfigConflictError,
  type ConfigOperationContext,
  runConfigOperation,
  runTrackedSideEffectOperation,
} from "@/lib/operations";
import {
  deleteDeploy,
  deployDirectoryExists,
  ensureSiteDirectories,
  moveSiteToOrphanStorage,
  removeOrphanedSiteDirectory,
  removeDeployDirectory,
  removeSiteDirectory,
  restoreSiteFromOrphanStorage,
} from "@/lib/sites/service";
import { dnsGateway } from "@/lib/system/cloudflare";
import { caddyGateway } from "@/lib/system/caddy";
import { formatSiteName } from "@/lib/utils/format";
import { isValidHostname, normalizeHostname } from "@/lib/utils/hostname";

export { ConfigConflictError };

export type CreateSiteInput = {
  slug: string;
  name: string;
  mainBranch: string;
  previewUrlFormat?: PreviewFormat;
};

export type UpdateSiteInput = {
  name: string;
  mainBranch: string;
  previewUrlFormat?: PreviewFormat;
};

export type UpdateSiteStableAliasInput = {
  stableAlias: string;
  stableAliasAutoTls: boolean;
  stableAliasUseCloudflare: boolean;
};

export type UpdateSitePreviewAccessInput = {
  previewLogin: string;
  previewPassword: string;
};

export type DeleteSiteInput = {
  removeFilesFromServer: boolean;
  removeDnsRecords: boolean;
};

function createPreviewAuth(
  site: SiteConfig | null,
  login: string,
  password: string,
  hash: string | null,
) {
  if (!login) {
    return {
      enabled: false,
      login: null,
      passwordHash: null,
    };
  }

  if (!hash && !password && !site?.previewAuth.passwordHash) {
    throw new Error("Preview password is required when enabling auth for the first time.");
  }

  return {
    enabled: true,
    login,
    passwordHash: hash ?? site?.previewAuth.passwordHash ?? null,
  };
}

function assertStableAliasAvailable(
  sites: SiteConfig[],
  siteSlug: string,
  alias: string,
  domain: string,
) {
  if (!alias) {
    return;
  }

  if (!isValidHostname(alias)) {
    throw new Error("Stable alias must be a valid hostname.");
  }

  if (alias === domain) {
    throw new Error("Stable alias cannot match the Selflify panel domain.");
  }

  for (const site of sites) {
    const canonicalHost = `${site.slug}.${domain}`;

    if (site.slug === siteSlug) {
      if (alias === canonicalHost) {
        throw new Error("Stable alias already matches the canonical site hostname.");
      }

      continue;
    }

    if (alias === canonicalHost) {
      throw new Error("Stable alias conflicts with another site's canonical hostname.");
    }

    if (site.stableAlias && alias === site.stableAlias) {
      throw new Error("Stable alias is already used by another site.");
    }

    if (alias.endsWith(`.${canonicalHost}`)) {
      throw new Error("Stable alias conflicts with another site's preview hostname space.");
    }
  }
}

export async function createSite(
  payload: CreateSiteInput,
  expectedRevision?: number,
): Promise<string> {
  let createdSite: SiteConfig | null = null;

  return runConfigOperation({
    label: `create-site:${payload.slug}`,
    expectedRevision,
    mutate: async (draft) => {
      if (payload.slug === "root") {
        throw new Error("The subdomain root is reserved.");
      }

      if (draft.sites.some((site) => site.slug === payload.slug)) {
        throw new Error("A site with this subdomain already exists.");
      }

      const site: SiteConfig = {
        deploymentId: crypto.randomUUID(),
        slug: payload.slug,
        name: formatSiteName(payload.name),
        mainBranch: payload.mainBranch,
        previewUrlFormat:
          payload.previewUrlFormat ?? routingSettings(draft.server).defaultPreviewUrlFormat,
        stableAlias: null,
        stableAliasAutoTls: false,
        stableAliasUseCloudflare: true,
        previewAuth: {
          enabled: false,
          login: null,
          passwordHash: null,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      draft.sites.push(site);
      assertRouting(draft);
      createdSite = site;

      return {
        config: draft,
        result: site.slug,
      };
    },
    beforePersist: async (config) => {
      if (!createdSite) return;
      await ensureSiteDirectories(config, createdSite);
    },
    rollbackBeforePersist: async (config) => {
      if (!createdSite) return;
      await removeSiteDirectory(config, createdSite);
    },
    afterApply: async (config) => {
      if (!createdSite || !managesDns(config)) return;
      await dnsGateway.syncSiteRecords(config, createdSite);
    },
  });
}

export async function updateSiteStableAlias(
  siteSlug: string,
  payload: UpdateSiteStableAliasInput,
  expectedRevision?: number,
  context?: ConfigOperationContext,
): Promise<string> {
  return runConfigOperation({
    ...context,
    label: `update-site-stable-alias:${siteSlug}`,
    expectedRevision,
    mutate: async (draft) => {
      const site = draft.sites.find((entry) => entry.slug === siteSlug);

      if (!site) {
        throw new Error("Site not found.");
      }

      const stableAlias = normalizeHostname(payload.stableAlias);

      assertStableAliasAvailable(draft.sites, siteSlug, stableAlias, draft.server.domain);

      site.stableAlias = stableAlias || null;
      site.stableAliasAutoTls = stableAlias ? payload.stableAliasAutoTls : false;
      site.stableAliasUseCloudflare = stableAlias ? payload.stableAliasUseCloudflare : true;
      site.updatedAt = new Date().toISOString();

      return {
        config: draft,
        result: site.slug,
      };
    },
  });
}

export async function updateSite(
  siteSlug: string,
  payload: UpdateSiteInput,
  expectedRevision?: number,
  context?: ConfigOperationContext,
): Promise<string> {
  let updatedSite: SiteConfig | null = null;
  let previousMainBranch: string | null = null;
  let shouldRemoveCreatedMainDeploy = false;

  return runConfigOperation({
    ...context,
    label: `update-site:${siteSlug}`,
    expectedRevision,
    mutate: async (draft) => {
      const site = draft.sites.find((entry) => entry.slug === siteSlug);

      if (!site) {
        throw new Error("Site not found.");
      }

      previousMainBranch = site.mainBranch;

      site.name = formatSiteName(payload.name);
      site.mainBranch = payload.mainBranch;
      if (payload.previewUrlFormat) site.previewUrlFormat = payload.previewUrlFormat;
      site.updatedAt = new Date().toISOString();
      updatedSite = { ...site };

      return {
        config: draft,
        result: site.slug,
      };
    },
    beforePersist: async (config) => {
      if (!updatedSite || !previousMainBranch) return;

      if (updatedSite.mainBranch !== previousMainBranch) {
        shouldRemoveCreatedMainDeploy = !(await deployDirectoryExists(
          config,
          updatedSite,
          updatedSite.mainBranch,
        ));
      }

      await ensureSiteDirectories(config, updatedSite);
    },
    rollbackBeforePersist: async (config) => {
      if (!updatedSite || !shouldRemoveCreatedMainDeploy) return;
      await removeDeployDirectory(config, updatedSite, updatedSite.mainBranch);
    },
    afterApply: async (config) => {
      if (!updatedSite || !managesDns(config)) return;
      await dnsGateway.syncSiteRecords(config, updatedSite);
    },
  });
}

async function updateSiteHeaders(
  siteSlug: string,
  expectedRevision: number,
  label: "response-headers" | "csp",
  update: (site: SiteConfig) => void,
): Promise<void> {
  await runConfigOperation({
    label: `update-site-${label}:${siteSlug}`,
    expectedRevision,
    mutate: async (draft) => {
      const site = draft.sites.find((entry) => entry.slug === siteSlug);
      if (!site) throw new Error("Site not found.");

      update(site);
      // Check conflicts between the two editors before writing the Caddyfile.
      siteConfigSchema.parse(site);
      site.updatedAt = new Date().toISOString();
      return { config: draft, result: undefined };
    },
  });
}

export async function updateSiteResponseHeaders(
  siteSlug: string,
  rules: ResponseHeader[],
  expectedRevision: number,
): Promise<void> {
  const headers = responseHeadersSchema.parse(rules);
  return updateSiteHeaders(siteSlug, expectedRevision, "response-headers", (site) => {
    if (headers.length) site.responseHeaders = headers;
    else delete site.responseHeaders;
  });
}

export async function updateSiteCsp(
  siteSlug: string,
  input: SiteCsp | null,
  expectedRevision: number,
): Promise<void> {
  const csp = siteCspSchema.nullable().parse(input);
  return updateSiteHeaders(siteSlug, expectedRevision, "csp", (site) => {
    if (csp) site.csp = csp;
    else delete site.csp;
  });
}

export async function updateSitePreviewAccess(
  siteSlug: string,
  payload: UpdateSitePreviewAccessInput,
  expectedRevision?: number,
  context?: ConfigOperationContext,
): Promise<string> {
  return runConfigOperation({
    ...context,
    label: `update-site-preview-access:${siteSlug}`,
    expectedRevision,
    mutate: async (draft) => {
      const site = draft.sites.find((entry) => entry.slug === siteSlug);

      if (!site) {
        throw new Error("Site not found.");
      }

      if (!payload.previewLogin && payload.previewPassword) {
        throw new Error("Preview password requires a preview login.");
      }

      if (site.previewAuth.enabled && !payload.previewLogin && !payload.previewPassword) {
        throw new Error("Use Reset to clear preview access.");
      }

      const previewHash =
        payload.previewLogin && payload.previewPassword
          ? await caddyGateway.hashPassword(draft, payload.previewPassword)
          : null;

      site.previewAuth = createPreviewAuth(
        site,
        payload.previewLogin,
        payload.previewPassword,
        previewHash,
      );
      site.updatedAt = new Date().toISOString();

      return {
        config: draft,
        result: site.slug,
      };
    },
  });
}

export async function resetSitePreviewAccess(
  siteSlug: string,
  expectedRevision?: number,
  context?: ConfigOperationContext,
): Promise<string> {
  return runConfigOperation({
    ...context,
    label: `reset-site-preview-access:${siteSlug}`,
    expectedRevision,
    mutate: async (draft) => {
      const site = draft.sites.find((entry) => entry.slug === siteSlug);

      if (!site) {
        throw new Error("Site not found.");
      }

      site.previewAuth = {
        enabled: false,
        login: null,
        passwordHash: null,
      };
      site.updatedAt = new Date().toISOString();

      return {
        config: draft,
        result: site.slug,
      };
    },
  });
}

export async function deleteSite(
  siteSlug: string,
  payload: DeleteSiteInput,
  expectedRevision?: number,
): Promise<void> {
  let removedSite: SiteConfig | null = null;
  let orphanPath: string | null = null;

  await runConfigOperation({
    label: `delete-site:${siteSlug}`,
    expectedRevision,
    mutate: async (draft) => {
      const site = draft.sites.find((entry) => entry.slug === siteSlug);

      if (!site) {
        throw new Error("Site not found.");
      }

      removedSite = { ...site };
      draft.sites = draft.sites.filter((entry) => entry.slug !== siteSlug);
      for (const token of draft.deployTokens) {
        if (
          !token.allSites &&
          !token.siteIds &&
          token.siteId === getDeploymentSiteId(site) &&
          !token.revokedAt
        )
          token.revokedAt = new Date().toISOString();
      }

      return {
        config: draft,
        result: undefined,
      };
    },
    beforePersist: async (config) => {
      if (!removedSite) return;
      orphanPath = await moveSiteToOrphanStorage(config, removedSite);
    },
    rollbackBeforePersist: async (config) => {
      if (!removedSite || !orphanPath) return;
      await restoreSiteFromOrphanStorage(config, removedSite, orphanPath);
    },
    afterApply: async (config) => {
      if (!removedSite) return;

      const errors: string[] = [];

      if (payload.removeDnsRecords && managesDns(config)) {
        try {
          await dnsGateway.deleteSiteRecords(config, removedSite);
        } catch (error) {
          errors.push(
            error instanceof Error ? error.message : "Could not remove managed DNS records.",
          );
        }
      }

      if (payload.removeFilesFromServer && orphanPath) {
        try {
          await removeOrphanedSiteDirectory(orphanPath);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : "Could not remove site files.");
        }
      }

      if (errors.length > 0) {
        throw new Error(errors.join(" "));
      }
    },
  });
}

export async function deleteSiteDeploy(
  siteSlug: string,
  deployName: string,
  expectedRevision?: number,
): Promise<void> {
  await runTrackedSideEffectOperation({
    label: `delete-deploy:${siteSlug}:${deployName}`,
    expectedRevision,
    task: async (config) => {
      const site = config.sites.find((entry) => entry.slug === siteSlug);

      if (!site) {
        throw new Error("Site not found.");
      }

      await deleteDeploy(config, site, deployName);
    },
  });
}
