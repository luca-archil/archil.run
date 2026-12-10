import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  // Repo pages mirror GitHub's URLs: github.com/<owner>/<repo> -> <this domain>/<owner>/<repo> (app/[owner]/[repo]).
  async redirects() {
    return [
      // The old /gh/ prefix.
      { source: "/gh/:owner/:repo/:rest*", destination: "/:owner/:repo", permanent: true },
      // A whole GitHub URL pasted after the domain: /github.com/owner/repo/...
      { source: "/github.com/:owner/:repo/:rest*", destination: "/:owner/:repo", permanent: false },
      // Deeper GitHub paths (/tree/main/src, /blob/..., /issues) land on the repo page. Not for our own top-level paths.
      { source: "/:owner((?!(?:api|_next|brand|gh|github\\.com)/)[^/]+)/:repo/:rest+", destination: "/:owner/:repo", permanent: false },
    ];
  },
  // Basic hardening: no framing (clickjacking), no MIME sniffing, no full URLs leaked to other sites.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
