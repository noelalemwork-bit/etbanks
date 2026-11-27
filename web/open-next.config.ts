import { defineCloudflareConfig } from "@opennextjs/cloudflare";

// Every page reads live D1 data or streams model output, so there is no ISR cache to configure.
export default defineCloudflareConfig({});
