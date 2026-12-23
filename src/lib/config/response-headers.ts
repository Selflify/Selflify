import { z } from "zod";

import { headerLimits } from "@/lib/sites/headers";

// These fields belong to the HTTP connection or determine the response framing.
const transportHeaders = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export const responseHeaderNameSchema = z
  .string()
  .max(headerLimits.name)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Enter a header name such as Cache-Control.")
  .refine((name) => !transportHeaders.has(name.toLowerCase()), {
    message: "The HTTP server manages this header.",
  });

// Caddy expands placeholders even in quoted tokens. Only allow literal, single-line values.
export const responseHeaderValueSchema = z
  .string()
  .max(headerLimits.value)
  .regex(/^[ -~]*$/, "Use a single line of printable ASCII for the header value.")
  .regex(/^[^`{}]*$/, "Header values cannot contain backticks or braces.")
  .trim();

const responseHeaderSchema = z.object({
  name: responseHeaderNameSchema,
  value: responseHeaderValueSchema.min(1, "Enter a value or choose Omit.").nullable(),
  scope: z.enum(["all", "stable", "preview"]),
});

export const responseHeadersSchema = z
  .array(responseHeaderSchema)
  .max(headerLimits.rules, `Use at most ${headerLimits.rules} response header rules.`)
  .superRefine((rules, ctx) => {
    const seen = new Set<string>();
    for (const [index, rule] of rules.entries()) {
      const scopes = rule.scope === "all" ? ["stable", "preview"] : [rule.scope];
      for (const scope of scopes) {
        const key = `${scope}:${rule.name.toLowerCase()}`;
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: [index, "name"],
            message: "Use only one rule per header for the same deployment.",
          });
          break;
        }
        seen.add(key);
      }
    }
  });

export type ResponseHeader = z.infer<typeof responseHeaderSchema>;
