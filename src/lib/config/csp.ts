import { z } from "zod";

import {
  responseHeaderNameSchema,
  responseHeaderValueSchema,
  type ResponseHeader,
} from "@/lib/config/response-headers";
import { cspLimits, defaultNonceHeader } from "@/lib/sites/headers";

// A bare nonce would be parsed as a host by the browser. Expand the shortcut
// only in source lists, never in URLs (including CSP reporting endpoints).
const policy = responseHeaderValueSchema
  .min(1, "Enter a policy.")
  .transform((value, ctx) => {
    if (!value.includes("CSP_NONCE")) return value;
    const directives = value.split(";");
    for (const [index, directive] of directives.entries()) {
      if (!directive.includes("CSP_NONCE")) continue;
      const normalized = directive.replaceAll(
        / (?:CSP_NONCE|'CSP_NONCE')(?= |$)/g,
        " 'nonce-CSP_NONCE'",
      );
      if (
        !/^ *(?:default-src|(?:script|style)-src(?:-elem)?) /i.test(normalized) ||
        normalized.replaceAll(/ 'nonce-CSP_NONCE'(?= |$)/g, "").includes("CSP_NONCE")
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Use CSP_NONCE as a source, for example script-src 'nonce-CSP_NONCE'.",
        });
        return z.NEVER;
      }
      directives[index] = normalized;
    }
    return directives.join(";");
  })
  .pipe(responseHeaderValueSchema);

function validPath(value: string) {
  return (
    /^\/[A-Za-z0-9._~+@/-]*$/.test(value) &&
    !value.includes("//") &&
    !value
      .split("/")
      .some((part) => [".", "..", ".selflify", "__preview_commit__"].includes(part.toLowerCase()))
  );
}

const route = z.object({
  path: z
    .string()
    .max(cspLimits.path)
    .refine(
      (path) => validPath(path.endsWith("/*") && path !== "/*" ? path.slice(0, -1) : path),
      "Enter an exact path like /signin or a prefix like /account/*.",
    ),
  policy,
});

const file = z
  .string()
  .transform((value) => (value.startsWith("/") ? value : "/" + value))
  .pipe(z.string().max(cspLimits.path))
  .refine(
    (value) => validPath(value) && !value.endsWith("/"),
    "Enter a file path like /index.html.",
  );

const reserved = new Set([
  "content-security-policy",
  "content-security-policy-report-only",
  "cache-control",
  "content-type",
  "content-encoding",
  "content-range",
  "etag",
  "last-modified",
  "accept-ranges",
  "set-cookie",
  "location",
]);

export const siteCspSchema = z
  .object({
    // Keep saved policies when the administrator moves enforcement to the frontend.
    headerEnabled: z.boolean().optional(),
    defaultPolicy: policy.optional(),
    routes: z.array(route).max(cspLimits.routes).default([]),
    nonce: z
      .object({
        header: responseHeaderNameSchema
          .refine(
            (name) => !reserved.has(name.toLowerCase()),
            "Choose a separate header for the nonce.",
          )
          .default(defaultNonceHeader),
        files: z
          .array(file)
          .min(1, "Enter at least one file for nonce replacement.")
          .max(cspLimits.files),
      })
      .optional(),
  })
  .superRefine(({ headerEnabled, defaultPolicy, routes, nonce }, ctx) => {
    if (!defaultPolicy && !routes.length && !nonce) {
      ctx.addIssue({ code: "custom", message: "Add a policy or enable nonce replacement." });
    }
    if (
      headerEnabled !== false &&
      !nonce &&
      [defaultPolicy, ...routes.map((rule) => rule.policy)].some((value) =>
        value?.includes("CSP_NONCE"),
      )
    ) {
      ctx.addIssue({ code: "custom", message: "Enable nonce replacement to use CSP_NONCE." });
    }
    if (nonce && new Set(nonce.files).size !== nonce.files.length) {
      ctx.addIssue({ code: "custom", message: "List each nonce file only once." });
    }
    const paths = new Set<string>();
    for (const [index, rule] of routes.entries()) {
      if (paths.has(rule.path)) {
        ctx.addIssue({
          code: "custom",
          path: ["routes", index, "path"],
          message: "Use only one policy per route.",
        });
      }
      paths.add(rule.path);
    }
  });

export type SiteCsp = z.infer<typeof siteCspSchema>;

export function validateSiteCspHeaders(
  { csp, responseHeaders }: { csp?: SiteCsp; responseHeaders?: ResponseHeader[] },
  ctx: z.RefinementCtx,
) {
  if (!csp || (csp.headerEnabled === false && !csp.nonce)) return;
  for (const { name } of responseHeaders ?? []) {
    const key = name.toLowerCase();
    if (key === "content-security-policy" || key === csp.nonce?.header.toLowerCase()) {
      ctx.addIssue({
        code: "custom",
        message: `Remove the ${name} rule from Response headers or change the CSP settings first.`,
      });
    }
  }
}
