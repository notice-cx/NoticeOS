import { Bell, Brain, CalendarDays, Cloud, ListTodo, Plug } from "lucide-react";
import { TASK_SNAPSHOTS } from "@shared/task-source";
import { useState } from "react";
import { cn } from "@/lib/utils";

const PROVIDER_LOGOS: Readonly<Record<string, string>> = {
  google: "/integrations/google.svg",
  "google-oauth-app": "/integrations/google.svg",
  "bing-webmaster": "/integrations/bing.png",
  dataforseo: "/integrations/dataforseo.png",
  clarity: "/integrations/clarity.png",
  posthog: "/integrations/posthog.svg",
  mediavine: "/integrations/mediavine.webp",
  adsense: "/integrations/adsense.svg",
  'adsense-oauth-app': '/integrations/adsense.svg',
  calendar: "/integrations/google-calendar.svg",
  cloudflare: "/integrations/cloudflare.svg",
  stripe: "/integrations/stripe.svg",
  crux: "/integrations/crux.png",
  mercury: "/integrations/mercury.svg",
  ntasks: "/integrations/ntasks.svg",
};

/** Decorative identity beside a visible provider name; connection state is separate. */
export function IntegrationLogo({
  provider,
  size = "default",
  className,
}: {
  provider: string;
  size?: "small" | "default" | "large";
  className?: string;
}) {
  const source = Object.hasOwn(PROVIDER_LOGOS, provider)
    ? PROVIDER_LOGOS[provider]
    : undefined;
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const showLogo = source !== undefined && source !== failedSource;
  // The task hub wears the Tasks glyph the sidebar uses; the alert webhooks and
  // the model wear their own Settings tabs' glyphs.
  const Icon = provider === "calendar" ? CalendarDays
    : provider === TASK_SNAPSHOTS || provider === "ntasks" ? ListTodo
    : provider === "cloudflare" ? Cloud
    : provider === "discord" ? Bell
    : provider === "local-model" ? Brain
    : Plug;
  return (
    <span
      aria-hidden
      className={cn("integration-logo", className)}
      data-provider-logo={provider}
      data-size={size}
      data-has-logo={showLogo}
    >
      {showLogo ? (
        <img
          src={source}
          alt=""
          width={40}
          height={40}
          className="integration-logo__image"
          onError={() => setFailedSource(source)}
        />
      ) : (
        <Icon className="integration-logo__glyph" />
      )}
    </span>
  );
}
