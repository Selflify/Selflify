import { managesDns, type RoutingSettings } from "@/lib/config/routing";
import { hashAdminPassword } from "@/lib/auth/passwords";
import type { SiteConfig } from "@/lib/config/schema";
import { runConfigOperation } from "@/lib/operations";
import { dnsGateway } from "@/lib/system/cloudflare";

export type SaveServerSettingsInput = RoutingSettings & {
  cloudflareApiToken?: string;
  domain: string;
  serverIp: string;
  caddyContactEmail: string;
};

export async function saveServerSettings(
  payload: SaveServerSettingsInput,
  expectedRevision?: number,
): Promise<void> {
  let previousDomain = "";
  let wasManaged = false;
  let previousSites: SiteConfig[] = [];

  await runConfigOperation({
    label: "save-settings:server",
    expectedRevision,
    mutate: async (draft) => {
      previousDomain = draft.server.domain;
      wasManaged = managesDns(draft);
      previousSites = structuredClone(draft.sites);

      draft.server.domain = payload.domain;
      draft.server.serverIp = payload.serverIp;
      draft.server.caddyContactEmail = payload.caddyContactEmail;
      if (payload.dnsProvider) {
        draft.server.dnsProvider = payload.dnsProvider;
        draft.server.certificateValidation = payload.certificateValidation;
        draft.server.defaultPreviewUrlFormat = payload.defaultPreviewUrlFormat;
        if (managesDns(draft)) {
          if (payload.cloudflareApiToken)
            draft.server.cloudflareApiToken = payload.cloudflareApiToken;
          if (!draft.server.cloudflareApiToken) throw new Error("Paste a Cloudflare API token.");
        }
      }

      return {
        config: draft,
        result: undefined,
      };
    },
    afterApply: async (config) => {
      if (!managesDns(config)) return;
      await dnsGateway.syncAllSiteRecords(config);

      if (wasManaged && previousDomain && previousDomain !== config.server.domain) {
        const previousConfig = {
          ...structuredClone(config),
          server: {
            ...config.server,
            domain: previousDomain,
          },
          sites: previousSites,
        };

        for (const site of previousSites) {
          await dnsGateway.deleteSiteRecords(previousConfig, site);
        }
      }
    },
  });
}

export type SaveAdminAccessInput = {
  adminLogin: string;
  adminPassword: string;
};

export async function saveAdminAccess(
  payload: SaveAdminAccessInput,
  expectedRevision?: number,
): Promise<void> {
  await runConfigOperation({
    label: "save-settings:admin",
    expectedRevision,
    mutate: async (draft) => {
      const credentialsChanged =
        draft.admin.login !== payload.adminLogin || Boolean(payload.adminPassword);

      draft.admin.login = payload.adminLogin;

      if (payload.adminPassword) {
        draft.admin.passwordHash = await hashAdminPassword(payload.adminPassword);
      }

      if (credentialsChanged) {
        draft.admin.configuredAt = new Date().toISOString();
      }

      return {
        config: draft,
        result: undefined,
      };
    },
  });
}

export async function saveCloudflareToken(
  cloudflareApiToken: string,
  expectedRevision?: number,
): Promise<void> {
  await runConfigOperation({
    label: "save-settings:cloudflare",
    expectedRevision,
    mutate: async (draft) => {
      draft.server.cloudflareApiToken = cloudflareApiToken;

      return {
        config: draft,
        result: undefined,
      };
    },
  });
}
