import { routingSettings, deployHostname } from "@/lib/config/routing";
import { readSelflifyConfig } from "@/lib/config/service";
import { deployNamePattern } from "@/lib/config/schema";
import { deployDirectoryExists } from "@/lib/sites/service";
import { isValidHostname, normalizeHostname } from "@/lib/utils/hostname";

// Caddy checks this internal endpoint before ordering a per-host HTTP-01 certificate.
export async function GET(request: Request) {
  const host = normalizeHostname(new URL(request.url).searchParams.get("domain") ?? "");
  if (!isValidHostname(host)) return new Response(null, { status: 403 });
  const config = await readSelflifyConfig();
  const { domain } = config.server;
  if (routingSettings(config.server).certificateValidation === "http-01") {
    for (const site of config.sites) {
      const suffix = `${site.previewUrlFormat === "flat" ? "--" : "."}${site.slug}.${domain}`;
      if (!host.endsWith(suffix)) continue;
      const deploy = host.slice(0, -suffix.length);
      if (
        deployNamePattern.test(deploy) &&
        deployHostname(domain, site, deploy) === host &&
        (await deployDirectoryExists(config, site, deploy))
      ) {
        return new Response(null, { status: 204 });
      }
    }
  }
  return new Response(null, { status: 403 });
}
