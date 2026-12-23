import { afterEach, describe, expect, it, vi } from "vitest";

import SiteDetailsPage from "@/app/(admin)/sites/[site]/page";
import { requireAdminSession } from "@/lib/auth/guards";
import { createDefaultConfig } from "@/lib/config/service";
import { getDeploySummary, listPreviewDeployPage } from "@/lib/sites/service";
import { renderWithProviders } from "@/test/render-with-providers";

vi.mock("@/app/actions", () => ({
  deleteDeployAction: vi.fn(),
  deleteSiteAction: vi.fn(),
  resetSitePreviewAccessAction: vi.fn(),
  updateSiteAction: vi.fn(),
  updateSiteCspAction: vi.fn(),
  updateSiteResponseHeadersAction: vi.fn(),
  updateSiteStableAliasAction: vi.fn(),
  updateSitePreviewAccessAction: vi.fn(),
}));

vi.mock("@/components/action-feedback-toast", () => ({
  ActionFeedbackToast: () => null,
}));

vi.mock("@/components/delete-site-dialog", () => ({
  DeleteSiteDialog: () => <button>Delete site</button>,
}));

vi.mock("@/components/form-submit-button", () => ({
  FormSubmitButton: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
}));

vi.mock("@/lib/auth/guards", () => ({
  requireAdminSession: vi.fn(),
}));

vi.mock("@/lib/sites/service", async () => {
  const actual = await vi.importActual<typeof import("@/lib/sites/service")>("@/lib/sites/service");

  return {
    ...actual,
    getDeploySummary: vi.fn(),
    listPreviewDeployPage: vi.fn(),
  };
});

describe("site details page", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("shows deploy inventory by default", async () => {
    const config = createDefaultConfig();
    config.sites = [
      {
        slug: "app",
        name: "app",
        mainBranch: "stable",
        stableAlias: null,
        stableAliasAutoTls: false,
        stableAliasUseCloudflare: true,
        previewAuth: {
          enabled: false,
          login: null,
          passwordHash: null,
        },
        createdAt: "2026-03-27T09:00:00.000Z",
        updatedAt: "2026-03-27T09:00:00.000Z",
      },
    ];

    vi.mocked(requireAdminSession).mockResolvedValue({
      config,
      session: { user: { name: "owner" }, expires: "2026-03-28T00:00:00.000Z" },
    });
    vi.mocked(getDeploySummary).mockResolvedValue({
      name: "stable",
      dir: "/var/www/app/stable",
      isMainBranch: true,
      sizeBytes: 1024,
      sizeLabel: "1.0 KB",
      modifiedAt: "2026-03-27T09:20:00.000Z",
      url: "https://app.example.dev",
    });
    vi.mocked(listPreviewDeployPage).mockResolvedValue({
      items: [
        {
          name: "pr-42",
          dir: "/var/www/app/pr-42",
          isMainBranch: false,
          sizeBytes: 512,
          sizeLabel: "512 B",
          modifiedAt: "2026-03-27T09:25:00.000Z",
          url: "https://pr-42.app.example.dev",
        },
      ],
      totalCount: 1,
      nextOffset: null,
    });

    const page = await SiteDetailsPage({
      params: Promise.resolve({ site: "app" }),
      searchParams: Promise.resolve({}),
    });
    const html = renderWithProviders(page);

    expect(html).toContain("App");
    expect(html).toContain("Open");
    expect(html).toContain("Deploy inventory");
    expect(html).toContain("Search deploys by name or hostname");
    expect(html).toContain("pr-42");
    expect(html).toContain(">app.example.dev<");
    expect(html).toContain(">pr-42.app.example.dev<");
    expect(html).toContain('href="https://app.example.dev"');
    expect(html).toContain('href="https://pr-42.app.example.dev"');
    expect(html).toContain("/var/www/app/stable");
    expect(html).toContain("/var/www/app/pr-42");
    expect(html).not.toContain("Danger zone");
    expect(html).not.toContain("Response headers");
    expect(html).not.toContain("Content Security Policy");
  });

  it("renders site configuration when requested explicitly", async () => {
    const config = createDefaultConfig();
    config.sites = [
      {
        slug: "app",
        name: "app",
        mainBranch: "stable",
        stableAlias: "www.example.com",
        stableAliasAutoTls: true,
        stableAliasUseCloudflare: false,
        csp: {
          routes: [{ path: "/signin", policy: "script-src 'nonce-CSP_NONCE'" }],
          nonce: { header: "X-App-Nonce", files: ["/index.html"] },
        },
        responseHeaders: [{ name: "X-Example", value: "from-config", scope: "stable" }],
        previewAuth: {
          enabled: true,
          login: "preview-user",
          passwordHash: "hashed",
        },
        createdAt: "2026-03-27T09:00:00.000Z",
        updatedAt: "2026-03-27T09:00:00.000Z",
      },
    ];

    vi.mocked(requireAdminSession).mockResolvedValue({
      config,
      session: { user: { name: "owner" }, expires: "2026-03-28T00:00:00.000Z" },
    });
    vi.mocked(getDeploySummary).mockResolvedValue(null);
    vi.mocked(listPreviewDeployPage).mockResolvedValue({
      items: [],
      totalCount: 0,
      nextOffset: null,
    });

    const page = await SiteDetailsPage({
      params: Promise.resolve({ site: "app" }),
      searchParams: Promise.resolve({
        view: "configuration",
        notice: "Updated app.",
      }),
    });
    const html = renderWithProviders(page);

    expect(html).toContain("App");
    expect(html).toContain('value="App"');
    expect(html).toContain("Configuration");
    expect(html).toContain("Stable alias");
    expect(html).toContain('value="www.example.com"');
    expect(html).toContain("Issue SSL certificate for this hostname");
    expect(html).toContain("Use Cloudflare for certificate issuance");
    expect(html).toContain("Content Security Policy");
    expect(html).toContain('value="/signin"');
    expect(html).toContain("nonce-CSP_NONCE");
    expect(html).toContain('value="X-App-Nonce"');
    expect(html).toContain("Response headers");
    expect(html).toContain('value="X-Example"');
    expect(html).toContain('value="from-config"');
    expect(html).toContain("Preview access");
    expect(html).toContain("Login");
    expect(html).toContain("Confirm password");
    expect(html).toContain("Danger zone");
    expect(html).not.toContain("Deploy inventory");
  });

  it("shows the stable alias in the stable deploy card when configured", async () => {
    const config = createDefaultConfig();
    config.sites = [
      {
        slug: "app",
        name: "app",
        mainBranch: "stable",
        stableAlias: "www.example.com",
        stableAliasAutoTls: true,
        stableAliasUseCloudflare: true,
        previewAuth: {
          enabled: false,
          login: null,
          passwordHash: null,
        },
        createdAt: "2026-03-27T09:00:00.000Z",
        updatedAt: "2026-03-27T09:00:00.000Z",
      },
    ];

    vi.mocked(requireAdminSession).mockResolvedValue({
      config,
      session: { user: { name: "owner" }, expires: "2026-03-28T00:00:00.000Z" },
    });
    vi.mocked(getDeploySummary).mockResolvedValue({
      name: "stable",
      dir: "/var/www/app/stable",
      isMainBranch: true,
      sizeBytes: 1024,
      sizeLabel: "1.0 KB",
      modifiedAt: "2026-03-27T09:20:00.000Z",
      url: "https://app.example.dev",
    });
    vi.mocked(listPreviewDeployPage).mockResolvedValue({
      items: [],
      totalCount: 0,
      nextOffset: null,
    });

    const page = await SiteDetailsPage({
      params: Promise.resolve({ site: "app" }),
      searchParams: Promise.resolve({}),
    });
    const html = renderWithProviders(page);

    expect(html).toContain(">app.example.dev<");
    expect(html).toContain(">www.example.com<");
    expect(html).toContain('href="https://www.example.com"');
  });
});
