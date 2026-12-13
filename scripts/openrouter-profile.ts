// Preloaded with `node --import ./scripts/openrouter-profile.ts` by openrouter-probe.ts (#587): adds an `openrouter`
// provider profile to PROVIDERS at runtime, so that ALFRED_PROVIDER=openrouter runs the real handler (handler-smoke.ts) and
// the probe's own queries through agentEnv() and managedPricingArgs() as a profile would, with nothing under src/ changed.
// The profile's base URL is the probe's loopback proxy, which adds the route's access headers; the key is a placeholder.
//   PROBE_PROXY_URL   the proxy's base URL (http://127.0.0.1:<port>)
//   PROBE_MODEL       the OpenRouter model ID every tier runs on
//   PROBE_SUB_MODEL   optional: the model ID of the haiku tier, for the subagent check
//   PROBE_PRICING     optional: a ProviderPricing as JSON; the SDK then prices every query at it (costBasis managed)

import { PROVIDERS } from "../src/agent/config.ts";
import type { ProviderPricing } from "../src/agent/pricing.ts";

const baseUrl = process.env.PROBE_PROXY_URL;
const model = process.env.PROBE_MODEL;
if (!baseUrl || !model) throw new Error("openrouter-profile.ts: PROBE_PROXY_URL and PROBE_MODEL must be set");
const pricing = process.env.PROBE_PRICING ? (JSON.parse(process.env.PROBE_PRICING) as ProviderPricing) : undefined;

(PROVIDERS as Record<string, unknown>).openrouter = {
  name: "openrouter",
  baseUrl,
  keyVar: "ALFRED_OPENROUTER_API_KEY",
  models: { sonnet: model, opus: model, haiku: process.env.PROBE_SUB_MODEL || model },
  pdfDocuments: false,
  autoClassifier: false,
  ...(pricing ? { pricing } : {}),
};
