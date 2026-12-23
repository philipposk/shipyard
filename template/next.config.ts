import type { NextConfig } from "next";

// Private app (scaffold --private sets NEXT_PUBLIC_SITE_PRIVATE=true): search engines are told to skip every page.
const SITE_PRIVATE = process.env.NEXT_PUBLIC_SITE_PRIVATE === "true";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  // No other site may show this one in a frame, change where its links point, or receive its forms. This does not limit
  // which scripts run: that needs a policy made for the app's own scripts (https://nextjs.org/docs/app/guides/content-security-policy).
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'" },
  // Turn these on per feature when the app really needs them (for example microphone=(self)).
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // `next dev` would add its own block to AGENTS.md, and the publish step refuses to run with unsaved changes.
  agentRules: false,
  experimental: { agentUpgrade: false },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: SITE_PRIVATE
          ? [...securityHeaders, { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" }]
          : securityHeaders,
      },
      { source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }] },
    ];
  },
};

export default nextConfig;
