"use client";

import { type FormEvent, useRef, useState, useTransition } from "react";
import {
  Box,
  Button,
  CloseButton,
  Flex,
  Grid,
  Heading,
  Input,
  Stack,
  Switch,
  Text,
  Textarea,
} from "@chakra-ui/react";
import { Plus } from "lucide-react";

import { updateSiteCspAction } from "@/app/actions";
import { FormField } from "@/components/form-field";
import type { SiteCsp } from "@/lib/config/csp";
import { cspLimits, defaultNonceHeader, headerLimits } from "@/lib/sites/headers";

type Props = {
  siteSlug: string;
  revision: number;
  csp?: SiteCsp;
  container: boolean;
};

function singleLine(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

function CspSwitch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <Switch.Root
      checked={checked}
      onCheckedChange={({ checked }) => onChange(checked)}
      justifyContent="space-between"
      cursor="pointer"
      w="full"
    >
      <Switch.HiddenInput />
      <Switch.Label fontSize="md" fontWeight="bold">
        {label}
      </Switch.Label>
      <Switch.Control bg="whiteAlpha.300" _checked={{ bg: "action.500" }}>
        <Switch.Thumb bg="white" />
      </Switch.Control>
    </Switch.Root>
  );
}

const codeField = {
  fontFamily: "mono",
  fontSize: "sm",
  spellCheck: false,
  bg: "blackAlpha.200",
} as const;

export function SiteCspSettings({ siteSlug, revision, csp, container }: Props) {
  const hasSavedPolicy = Boolean(csp?.defaultPolicy || csp?.routes.length);
  const [sendHeader, setSendHeader] = useState(hasSavedPolicy && csp?.headerEnabled !== false);
  const [fallback, setFallback] = useState(csp?.defaultPolicy ?? "");
  const [rows, setRows] = useState(() => csp?.routes.map((rule, id) => ({ ...rule, id })) ?? []);
  const nextId = useRef(rows.length);
  const [enabled, setEnabled] = useState(Boolean(csp?.nonce));
  const [header, setHeader] = useState(csp?.nonce?.header ?? defaultNonceHeader);
  const [files, setFiles] = useState(csp?.nonce?.files.join("\n") ?? "/index.html");
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();

  function edit(id: number, patch: Partial<SiteCsp["routes"][number]>) {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }

  // Switching to a frontend policy keeps saved rules, without submitting hidden edits.
  const defaultPolicy = sendHeader ? singleLine(fallback) || undefined : csp?.defaultPolicy;
  const routes = sendHeader
    ? rows.map(({ path, policy }) => ({ path: path.trim(), policy: singleLine(policy) }))
    : (csp?.routes ?? []);
  const hasPolicy = Boolean(defaultPolicy || routes.length);
  const settings: SiteCsp | null =
    hasPolicy || enabled
      ? {
          headerEnabled: !sendHeader && hasPolicy ? false : undefined,
          defaultPolicy,
          routes,
          nonce: enabled
            ? {
                header: header.trim(),
                files: files
                  .split("\n")
                  .map((file) => file.trim())
                  .filter(Boolean),
              }
            : undefined,
        }
      : null;

  function save(event: FormEvent<HTMLFormElement>) {
    // A native form reset after a rejected save would reset the two switches.
    event.preventDefault();
    startTransition(async () => {
      setError(await updateSiteCspAction(siteSlug, revision, settings));
    });
  }

  return (
    <Box
      rounded="2xl"
      borderWidth="1px"
      borderColor="border"
      bg="rgba(17,17,24,0.88)"
      p={{ base: "5", md: "6" }}
      boxShadow="panel"
    >
      <Heading size="lg">Content Security Policy (CSP)</Heading>
      <Text color="muted" mt="1" fontSize="sm">
        Applies to the stable site, its alias and all previews.
      </Text>
      <form className="form-layout" onSubmit={save} onChange={() => setError("")}>
        <Grid
          mt="5"
          borderTopWidth="1px"
          templateColumns={{ base: "minmax(0, 1fr)", lg: "repeat(2, minmax(0, 1fr))" }}
        >
          <Stack gap="4" py="5" pe={{ lg: "6" }}>
            <Stack gap="1.5">
              <CspSwitch label="Send CSP header" checked={sendHeader} onChange={setSendHeader} />
              <Text fontSize="sm" color="muted">
                {!sendHeader ? (
                  "Keep this off to define CSP in your HTML."
                ) : enabled ? (
                  <>
                    Use{" "}
                    <Text as="code" color="action.200">
                      {"'nonce-CSP_NONCE'"}
                    </Text>{" "}
                    in script-src or style-src.
                  </>
                ) : (
                  "Leave the default empty to target specific routes."
                )}
              </Text>
            </Stack>
            {sendHeader ? (
              <FormField label="Default policy" htmlFor="csp-default" flex="1">
                <Textarea
                  {...codeField}
                  id="csp-default"
                  value={fallback}
                  onChange={(event) => setFallback(event.target.value)}
                  placeholder={
                    enabled
                      ? "default-src 'self'; script-src 'nonce-CSP_NONCE'"
                      : "default-src 'self'; object-src 'none'"
                  }
                  rows={3}
                  flex={enabled ? { lg: "1 0 auto" } : undefined}
                  maxLength={headerLimits.value}
                />
              </FormField>
            ) : enabled ? (
              <Stack gap="2" flex="1">
                <Text fontSize="sm" fontWeight="bold">
                  HTML example
                </Text>
                <Box
                  as="pre"
                  flex="1"
                  fontSize={{ base: "xs", md: "sm" }}
                  lineHeight="1.65"
                  color="action.200"
                  whiteSpace="pre-wrap"
                  overflowWrap="anywhere"
                  p="3"
                  bg="blackAlpha.300"
                  rounded="md"
                >
                  {`<meta
  http-equiv="Content-Security-Policy"
  content="script-src
    'nonce-CSP_NONCE'">

<script nonce="CSP_NONCE"
  src="/app.js"></script>`}
                </Box>
              </Stack>
            ) : null}
            {!sendHeader && hasSavedPolicy ? (
              <Text fontSize="sm" color="muted">
                Saved policies stay available when you turn the header back on.
              </Text>
            ) : null}
          </Stack>
          <Stack
            gap="4"
            py="5"
            ps={{ lg: "6" }}
            borderTopWidth={{ base: "1px", lg: "0" }}
            borderLeftWidth={{ lg: "1px" }}
          >
            <Stack gap="1.5">
              <CspSwitch label="Generate nonce" checked={enabled} onChange={setEnabled} />
              <Text fontSize="sm" color="muted">
                Replace{" "}
                <Text as="code" color="action.200">
                  CSP_NONCE
                </Text>{" "}
                with a new value per response.
              </Text>
            </Stack>
            {enabled ? (
              <>
                <FormField label="Static files" htmlFor="csp-files">
                  <Textarea
                    {...codeField}
                    id="csp-files"
                    value={files}
                    onChange={(event) => setFiles(event.target.value)}
                    required
                    rows={2}
                    placeholder="/index.html"
                    aria-describedby="csp-files-help"
                  />
                  <Text id="csp-files-help" color="muted" fontSize="xs">
                    One path per line. Use /index.html for SPA routes.
                  </Text>
                </FormField>
                <FormField label="Nonce header" htmlFor="csp-header">
                  <Input
                    {...codeField}
                    id="csp-header"
                    value={header}
                    onChange={(event) => setHeader(event.target.value)}
                    required
                    maxLength={headerLimits.name}
                  />
                </FormField>
              </>
            ) : null}
          </Stack>
        </Grid>
        {sendHeader ? (
          <Stack gap="4" py="5" borderTopWidth="1px">
            <Flex align="center" justify="space-between" gap="2" wrap="wrap">
              <Heading size="md">Route overrides</Heading>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rows.length >= cspLimits.routes}
                onClick={() => {
                  setError("");
                  const id = nextId.current++;
                  setRows((current) => [...current, { id, path: "", policy: "" }]);
                }}
              >
                <Plus size={15} /> Add route
              </Button>
            </Flex>
            <Text fontSize="sm" color="muted" mt="-2">
              An exact match like /signin takes priority over a prefix like /account/*.
            </Text>
            {rows.map(({ id, path, policy }, index) => (
              <Grid
                key={id}
                gap="3"
                templateColumns={{
                  base: "minmax(0, 1fr) auto",
                  lg: "minmax(0, 1fr) min(50cqi, 32rem) auto",
                }}
              >
                <FormField label="Route" htmlFor={`csp-path-${id}`}>
                  <Input
                    {...codeField}
                    id={`csp-path-${id}`}
                    value={path}
                    placeholder="/signin"
                    required
                    maxLength={cspLimits.path}
                    onChange={(event) => edit(id, { path: event.target.value })}
                  />
                </FormField>
                <FormField
                  label="Route policy"
                  htmlFor={`csp-policy-${id}`}
                  gridColumn={{ base: "1 / -1", lg: "auto" }}
                >
                  <Textarea
                    {...codeField}
                    id={`csp-policy-${id}`}
                    value={policy}
                    placeholder="default-src 'self'; frame-ancestors 'none'"
                    rows={1}
                    minH="10"
                    autoresize
                    required
                    maxLength={headerLimits.value}
                    onChange={(event) => edit(id, { policy: event.target.value })}
                  />
                </FormField>
                <CloseButton
                  type="button"
                  mt="7"
                  gridArea={{ base: "1 / 2", lg: "auto" }}
                  color="whiteAlpha.700"
                  aria-label={`Remove CSP route ${index + 1}`}
                  onClick={() => {
                    setError("");
                    setRows((current) => current.filter((row) => row.id !== id));
                  }}
                />
              </Grid>
            ))}
          </Stack>
        ) : null}
        {enabled && container ? (
          <Text fontSize="sm" color="muted" mb="4">
            Containers receive X-CSP-Nonce in the request. Insert it in trusted markup in the app.
          </Text>
        ) : null}
        {error ? (
          <Text role="alert" color="red.300" mb="4">
            {error}
          </Text>
        ) : null}
        <Flex gap="4" align="center" pt="4" borderTopWidth="1px" wrap="wrap">
          <Button
            type="submit"
            loading={pending}
            bg="action.500"
            color="white"
            _hover={{ bg: "action.600" }}
            disabled={JSON.stringify(settings) === JSON.stringify(csp ?? null)}
            loadingText="Saving CSP"
          >
            Save CSP
          </Button>
          {enabled ? (
            <Text fontSize="xs" color="muted" fontFamily="mono">
              Cache-Control: private, no-store
            </Text>
          ) : null}
        </Flex>
      </form>
    </Box>
  );
}
