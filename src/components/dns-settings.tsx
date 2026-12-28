"use client";

import { useState } from "react";
import { Input, NativeSelect, Text } from "@chakra-ui/react";

import { FormField } from "@/components/form-field";
import {
  routingSettings,
  type RoutingSettings,
  type PreviewFormat,
  type DnsProvider,
  type CertificateValidation,
} from "@/lib/config/routing";
import {
  CLOUDFLARE_API_TOKEN_HTML_PATTERN,
  CLOUDFLARE_API_TOKEN_MESSAGE,
} from "@/lib/system/cloudflare-token";

interface FormatProps {
  domain: string;
  slug?: string;
  format: PreviewFormat;
  onChange?: (format: PreviewFormat) => void;
}

export function PreviewFormatField({ domain, slug, format, onChange }: FormatProps) {
  const name = onChange ? "defaultPreviewUrlFormat" : "previewUrlFormat";
  const host = `${slug || "app"}.${domain || "example.com"}`;
  return (
    <FormField
      label={onChange ? "Default preview URL format" : "Preview URL format"}
      htmlFor={name}
      hint={
        onChange
          ? "Applies to new sites. Existing preview URLs stay unchanged."
          : "Changing the format changes all preview links for this site."
      }
    >
      <NativeSelect.Root className="dns-select">
        <NativeSelect.Field
          name={name}
          id={name}
          {...(onChange
            ? {
                value: format,
                onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
                  onChange(event.target.value as PreviewFormat),
              }
            : { defaultValue: format })}
        >
          <option value="legacy">Legacy · pr-123.{host}</option>
          <option value="flat">Flat · pr-123--{host}</option>
        </NativeSelect.Field>
        <NativeSelect.Indicator />
      </NativeSelect.Root>
    </FormField>
  );
}

interface DnsSettingsProps {
  domain: string;
  initial?: RoutingSettings;
  hasToken?: boolean;
}

export function DnsSettings({ domain, initial, hasToken }: DnsSettingsProps) {
  const settings = routingSettings(initial ?? {});
  const [provider, setProvider] = useState<DnsProvider>(settings.dnsProvider);
  const [validation, setValidation] = useState<CertificateValidation>(
    settings.certificateValidation,
  );
  const [format, setFormat] = useState<PreviewFormat>(settings.defaultPreviewUrlFormat);
  const external = provider === "external";
  const tokenId = initial ? "infrastructure-cloudflare-token" : "setup-cloudflare-api-token";
  return (
    <>
      <Text fontWeight="700" mt="2">
        DNS &amp; TLS
      </Text>
      <FormField
        label="DNS provider"
        htmlFor="dns-provider"
        hint={
          external
            ? "Manage the domain and wildcard A records at your DNS provider. Selflify will leave them unchanged."
            : "Selflify manages A records in the primary Cloudflare zone."
        }
      >
        <NativeSelect.Root className="dns-select">
          <NativeSelect.Field
            name="dnsProvider"
            id="dns-provider"
            value={provider}
            onChange={(event) => {
              const next = event.target.value as DnsProvider;
              setProvider(next);
              setValidation(next === "external" ? "acme-dns" : "cloudflare");
              setFormat(next === "external" ? "flat" : "legacy");
            }}
          >
            <option value="cloudflare">Cloudflare</option>
            <option value="external">External DNS</option>
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
      </FormField>
      <FormField
        label="Certificate validation"
        htmlFor="certificate-validation"
        hint={
          validation === "acme-dns"
            ? "Install mapping.json and credentials in runtime/acme-dns. Register the primary wildcard and each Legacy site separately."
            : validation === "http-01"
              ? "Issues one certificate per hostname. Requires public port 80. Certificate authority rate limits apply."
              : "Caddy uses the Cloudflare token to validate wildcard certificates."
        }
      >
        <NativeSelect.Root className="dns-select">
          <NativeSelect.Field
            name="certificateValidation"
            id="certificate-validation"
            value={validation}
            onChange={(event) => setValidation(event.target.value as CertificateValidation)}
          >
            {!external && <option value="cloudflare">Cloudflare DNS-01</option>}
            {external && <option value="acme-dns">ACME-DNS</option>}
            <option value="http-01">HTTP-01</option>
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
      </FormField>
      {!external && !hasToken && (
        <FormField
          label="Cloudflare API token"
          htmlFor={tokenId}
          hint="Required for automatic DNS updates."
        >
          <Input
            id={tokenId}
            name="cloudflareApiToken"
            type="password"
            onInput={(event) => event.currentTarget.setCustomValidity("")}
            onInvalid={(event) =>
              event.currentTarget.setCustomValidity(CLOUDFLARE_API_TOKEN_MESSAGE)
            }
            placeholder="Paste a Cloudflare API token"
            autoComplete="off"
            required
            minLength={20}
            pattern={CLOUDFLARE_API_TOKEN_HTML_PATTERN}
            title={CLOUDFLARE_API_TOKEN_MESSAGE}
            bg="rgba(255,255,255,0.04)"
            borderColor="rgba(255,255,255,0.08)"
          />
        </FormField>
      )}
      <PreviewFormatField format={format} onChange={setFormat} domain={domain} />
    </>
  );
}
