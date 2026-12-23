"use client";

import { Fragment, useRef, useState } from "react";
import {
  Box,
  Button,
  CloseButton,
  Flex,
  Grid,
  Heading,
  Input,
  Stack,
  Text,
} from "@chakra-ui/react";

import { updateSiteResponseHeadersAction } from "@/app/actions";
import { FormField } from "@/components/form-field";
import { FormCombobox, FormSelect } from "@/components/form-select";
import { FormSubmitButton } from "@/components/form-submit-button";
import type { ResponseHeader } from "@/lib/config/response-headers";
import { commonResponseHeaders, headerLimits, staticCacheControl } from "@/lib/sites/headers";

const headerNames = [...Object.keys(commonResponseHeaders), "Cache-Control"];
const actions = [
  { value: "set", label: "Set" },
  { value: "omit", label: "Omit" },
];
const scopes = [
  { value: "all", label: "All deploys" },
  { value: "stable", label: "Stable" },
  { value: "preview", label: "Previews" },
] satisfies { value: ResponseHeader["scope"]; label: string }[];

type Props = {
  siteSlug: string;
  revision: number;
  headers: ResponseHeader[];
};

export function SiteResponseHeaders({ siteSlug, revision, headers }: Props) {
  const [rows, setRows] = useState(() =>
    headers.map(({ name, scope, value }, id) => ({
      id,
      name,
      scope,
      value: value ?? "",
      omit: value === null,
    })),
  );
  const nextId = useRef(rows.length);
  const [error, setError] = useState("");

  function edit(id: number, patch: Partial<(typeof rows)[number]>) {
    setError("");
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }

  const rules = rows.map(({ name, value, omit, scope }) => ({
    name: name.trim(),
    value: omit ? null : value,
    scope,
  }));
  const changed =
    rules.length !== headers.length ||
    rules.some(({ name, value, scope }, index) => {
      const saved = headers[index];
      return name !== saved.name || value !== saved.value || scope !== saved.scope;
    });

  async function save() {
    setError(await updateSiteResponseHeadersAction(siteSlug, revision, rules));
  }

  return (
    <Box
      rounded="2xl"
      borderWidth="1px"
      borderColor="rgba(255,255,255,0.08)"
      bg="rgba(17,17,24,0.88)"
      p={{ base: "5", md: "6" }}
      boxShadow="panel"
    >
      <Heading size="lg">Response headers</Heading>
      <Text color="muted" mt="2">
        Set or omit headers for this site. Stable includes the site alias. Remove a rule to restore
        the default.
      </Text>
      <Box as="details" mt="3" fontSize="sm">
        <Box as="summary" cursor="pointer">
          Selflify defaults
        </Box>
        <Grid
          as="dl"
          mt="3"
          columnGap="4"
          rowGap="1"
          templateColumns={{ base: "1fr", md: "auto 1fr" }}
          overflowWrap="anywhere"
        >
          {Object.entries(commonResponseHeaders).map(([name, value]) => (
            <Fragment key={name}>
              <dt>{name}</dt>
              <Text as="dd" color="muted">
                {value}
              </Text>
            </Fragment>
          ))}
          <dt>Cache-Control (static assets)</dt>
          <Text as="dd" color="muted">
            {staticCacheControl.assets}
          </Text>
          <dt>Cache-Control (HTML and /)</dt>
          <Text as="dd" color="muted">
            {staticCacheControl.html}
          </Text>
        </Grid>
      </Box>
      <form className="form-layout" action={save}>
        <Stack gap="4" mt="5">
          {rows.map(({ id, name, scope, value, omit }, index) => (
            <Grid
              key={id}
              gap="3"
              alignItems="end"
              borderTopWidth={{ base: index ? "1px" : "0", lg: "0" }}
              pt={{ base: index ? "4" : "0", lg: "0" }}
              templateColumns={{
                base: "minmax(5.75rem, 1fr) minmax(0, 1fr) auto",
                lg: "minmax(0, 1fr) 7rem minmax(0, 1.6fr) 9rem auto",
              }}
            >
              <FormField
                label="Header name"
                htmlFor={`header-name-${id}`}
                gridColumn={{ base: "1 / 3", lg: "auto" }}
              >
                <FormCombobox
                  id={`header-name-${id}`}
                  suggestions={headerNames}
                  value={name}
                  onChange={(name) => edit(id, { name })}
                  placeholder="Referrer-Policy"
                  maxLength={headerLimits.name}
                />
              </FormField>
              <FormField label="Action" htmlFor={`header-action-${id}`}>
                <FormSelect
                  id={`header-action-${id}`}
                  options={actions}
                  value={omit ? "omit" : "set"}
                  onChange={(action) => edit(id, { omit: action === "omit" })}
                />
              </FormField>
              <FormField
                label="Value"
                htmlFor={`header-value-${id}`}
                gridColumn={{ base: "1 / -1", lg: "auto" }}
                gridRow={{ base: "2", lg: "auto" }}
              >
                <Input
                  id={`header-value-${id}`}
                  value={omit ? "" : value}
                  onChange={(event) => edit(id, { value: event.target.value })}
                  placeholder={omit ? "Omitted" : "no-referrer"}
                  disabled={omit}
                  maxLength={headerLimits.value}
                  spellCheck={false}
                  required={!omit}
                />
              </FormField>
              <FormField
                label="Applies to"
                htmlFor={`header-scope-${id}`}
                gridColumn={{ base: "2 / -1", lg: "auto" }}
              >
                <FormSelect
                  id={`header-scope-${id}`}
                  options={scopes}
                  value={scope}
                  onChange={(scope) => edit(id, { scope })}
                />
              </FormField>
              <CloseButton
                type="button"
                gridArea={{ base: "1 / 3", lg: "auto" }}
                aria-label={`Remove header rule ${index + 1}`}
                onClick={() => {
                  setError("");
                  setRows((current) => current.filter((row) => row.id !== id));
                }}
              />
            </Grid>
          ))}
          {error ? (
            <Text role="alert" color="red.300">
              {error}
            </Text>
          ) : null}
          <Flex gap="3" wrap="wrap">
            <Button
              type="button"
              variant="outline"
              disabled={rows.length >= headerLimits.rules}
              onClick={() => {
                const id = nextId.current++;
                setRows((current) => [
                  ...current,
                  { id, name: "", value: "", omit: false, scope: "all" },
                ]);
              }}
            >
              Add header
            </Button>
            <FormSubmitButton
              bg="action.500"
              color="white"
              _hover={{ bg: "action.600" }}
              disabled={!changed}
              pendingText="Saving headers"
            >
              Save headers
            </FormSubmitButton>
          </Flex>
        </Stack>
      </form>
    </Box>
  );
}
