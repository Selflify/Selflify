import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { getConfigPath } from "@/lib/config/paths";
import { isValidHostname } from "@/lib/utils/hostname";

const registration = z.object({
  challenge: z.string(),
  target: z.string().refine(isValidHostname),
  credentials_file: z.string(),
});

// The map contains public CNAMEs. Caddy reads the credentials directly from the mount.
export function loadAcmeDns(domain: string) {
  const directory = path.join(path.dirname(getConfigPath()), "acme-dns");
  let mapping: Record<string, unknown>;
  try {
    mapping = JSON.parse(readFileSync(path.join(directory, "mapping.json"), "utf8"));
  } catch {
    throw new Error("Install the ACME-DNS mapping in runtime/acme-dns/mapping.json first.");
  }
  const targets = new Set<string>();
  return (slug?: string) => {
    const suffix = slug ? `${slug}.${domain}` : domain;
    const wildcard = `*.${suffix}`;
    const entry = registration.safeParse(mapping?.[wildcard]);
    const file = `caddy/${slug ?? "root"}.json`;
    if (
      !entry.success ||
      entry.data.challenge !== `_acme-challenge.${suffix}` ||
      entry.data.credentials_file !== file
    ) {
      throw new Error(
        `Missing or invalid ACME-DNS registration for ${wildcard}. Check mapping.json.`,
      );
    }
    const target = entry.data.target.toLowerCase();
    if (targets.has(target))
      throw new Error(`Use a separate ACME-DNS registration for ${wildcard}.`);
    targets.add(target);
    const credentials = path.join(directory, file);
    try {
      const account = JSON.parse(readFileSync(credentials, "utf8"));
      if (
        !account.username ||
        !account.password ||
        !account.server_url ||
        account.subdomain !== target.split(".")[0]
      )
        throw new Error();
    } catch {
      throw new Error(`Missing or mismatched ACME-DNS credentials for ${wildcard}. Check ${file}.`);
    }
    return `    tls {
        dns acmedns "${credentials}"
        dns_challenge_override_domain ${target}
    }\n`;
  };
}
