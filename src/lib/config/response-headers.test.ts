import { describe, expect, it } from "vitest";

import { responseHeadersSchema } from "@/lib/config/response-headers";

const rule = { name: "X-Example", value: "site", scope: "all" };

describe("site response headers", () => {
  it("allows different stable and preview values for the same header", () => {
    expect(
      responseHeadersSchema.parse([
        { ...rule, scope: "stable", value: null },
        { ...rule, scope: "preview", value: '  file="a b"  ' },
      ]),
    ).toEqual([
      { ...rule, scope: "stable", value: null },
      { ...rule, scope: "preview", value: 'file="a b"' },
    ]);
  });

  it.each(["stable", "preview", "all"])("rejects overlapping rules for %s", (scope) => {
    expect(
      responseHeadersSchema.safeParse([rule, { ...rule, scope, name: "x-example", value: null }])
        .success,
    ).toBe(false);
  });

  it.each([
    "",
    "Bad Name",
    "Name:",
    "X-Test\n",
    "-Server",
    "+Server",
    "*",
    "X-*",
    "content-LENGTH",
    "Transfer-Encoding",
    "Connection",
  ])("rejects invalid or server-managed header %j", (name) => {
    expect(responseHeadersSchema.safeParse([{ ...rule, name }]).success).toBe(false);
  });

  it.each([
    "",
    " ",
    "one\r\nX-Other: two",
    "line\n",
    "a\0b",
    "a`b",
    "{http.request.host}",
    "{$ENV}",
    "x".repeat(8193),
  ])("rejects unsafe or empty header value %#", (value) => {
    expect(responseHeadersSchema.safeParse([{ ...rule, value }]).success).toBe(false);
  });
});
