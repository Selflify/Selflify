export const commonResponseHeaders = {
  "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet, noimageindex",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
};

export const staticCacheControl = {
  assets: "public, max-age=31536000, immutable",
  html: "no-store, no-cache, must-revalidate",
};

export const headerLimits = { rules: 32, name: 128, value: 8192 };

export const cspLimits = { routes: 32, files: 32, path: 512 };
export const defaultNonceHeader = "X-CSP-Nonce";
