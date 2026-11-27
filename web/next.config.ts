import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

const nextConfig: NextConfig = {
  // No cacheComponents / partialPrefetching: on Workers they share a promise across
  // requests, which the runtime refuses (every page 500'd with "This promise was
  // created by a request that has since ended"). Nothing here needs them: pages are
  // client-rendered and the API routes opt out of caching with connection().
  devIndicators: false,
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

// Gives `next dev` the same D1 / R2 bindings (local state in .wrangler/) as the deployed Worker.
initOpenNextCloudflareForDev();
