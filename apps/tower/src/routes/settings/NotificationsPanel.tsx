import { Link } from "react-router-dom";
import { DISCORD_REVENUE_KEY, TOWER_CONFIG_FILES } from "@noticeos/contract/configuration";
import { KnobEditor } from "@/components/KnobEditor";
import { SettingsPanel } from "./SettingsPanel";

export function NotificationsPanel({ dailyRevenue }: { dailyRevenue: boolean }) {
  return (
    <SettingsPanel id="discord" title="Notifications" aside={
      <Link to="/integrations?provider=discord" className="inline-flex min-h-11 items-center text-sm underline underline-offset-4">Manage webhooks</Link>
    }>
      <p className="text-sm text-muted-foreground">Choose a default channel and route backup failures, other alerts, data source failures and daily revenue to named webhooks.</p>
      <KnobEditor
        label="Daily revenue"
        explain="Daily revenue updates show each product’s earnings, report time, change from last week and monthly outlook."
        current={dailyRevenue}
        format={(value) => value === true ? "On" : "Off"}
        makeOp={(value, current) => ({
          kind: "file-json-set",
          file: TOWER_CONFIG_FILES.constants,
          pointer: `/${DISCORD_REVENUE_KEY}`,
          expect: current,
          value,
        })}
        control={{ type: "toggle", onValue: true, offValue: false, onLabel: "On", offLabel: "Off", groupLabel: "Daily revenue" }}
        slug="discord-revenue"
        autosave
        statesReadOnly={false}
      />
    </SettingsPanel>
  );
}
