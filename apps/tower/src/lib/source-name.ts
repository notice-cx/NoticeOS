const SHORT: Readonly<Record<string, string>> = {
  gsc: "Search Console",
  ga4: "GA4",
  "bing-webmaster": "Bing",
  dataforseo: "DataForSEO",
  clarity: "Clarity",
  posthog: "PostHog",
  "nightly-report": "Nightly report",
  egress: "Internet connection",
  uptime: "Uptime",
  "ad-network": "Ad network",
  "affiliate-cj": "Affiliate — CJ",
  "affiliate-amazon": "Affiliate — Amazon",
  "deploy-annotations": "Deploy annotations",
  "github-app": "GitHub App",
  "discord-webhooks": "Notifications",
};

/** A data source's name where room is short; its own page carries the full one. */
export function shortSourceName(id: string, label: string): string {
  return SHORT[id] ?? label.replace(/\s*\(.*\)\s*$/, "");
}
