import { useNavigate } from "react-router-dom";
import { Bell, Blocks, Bot, Brain, Building2, Building, Database, FolderKanban, Monitor, Settings2, ShieldAlert, Users } from "lucide-react";
import { Tabs, type TabSpec } from "@/components/Tabs";
import { fieldClass } from "@/components/ui/field";

/** The Settings tabs, in reading order: what every installation sets first,
 * then how alerts judge, how data arrives, the TV, who owns what, where tasks
 * live, and the host. `general` is the index tab: `/settings` is General. */
export const SETTINGS_TABS = [
  "general",
  "members",
  "agents",
  "ai",
  "alert-rules",
  "notifications",
  "data-collection",
  "tv-dashboard",
  "ownership",
  "task-projects",
  "customer-workspaces",
  "installation",
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

const TAB_LABEL: Record<SettingsTab, string> = {
  general: "General",
  ai: "Portfolio review",
  "alert-rules": "Alert rules",
  notifications: "Notifications",
  "data-collection": "Data collection",
  "tv-dashboard": "TV dashboard",
  ownership: "Ownership",
  "task-projects": "Task projects",
  "customer-workspaces": "Customer workspaces",
  installation: "Installation",
  members: "Members",
  agents: "Connected agents",
};

const TAB_ICON = {
  general: Settings2, members: Users, agents: Bot, ai: Brain, "alert-rules": ShieldAlert,
  notifications: Bell, "data-collection": Database, "tv-dashboard": Monitor,
  ownership: Building2, "task-projects": FolderKanban, "customer-workspaces": Building, installation: Blocks,
};

export const SETTINGS_TAB_IDS = "settings-tab";

export const SETTINGS_TAB_PANEL_ID = "settings-tab-panel";

/** The URL of one tab. General is the bare `/settings`. */
export function settingsPath(tab: SettingsTab): string {
  return tab === "general" ? "/settings" : `/settings/${tab}`;
}

/** A URL segment → the tab it names, among the tabs this installation shows.
 * Anything else reads as General: a mistyped tab is still Settings. */
export function settingsTabFromParam(
  param: string | undefined,
  shown: readonly SettingsTab[],
): SettingsTab {
  return (shown as readonly string[]).includes(param ?? "") ? (param as SettingsTab) : "general";
}

/**
 * The page's addresses from before it had tabs, when each section was a hash
 * on `/settings`. Filed tasks, bookmarks and older builds still carry them, so
 * each one keeps landing on the tab that holds its section now.
 */
const SECTION_TAB: Readonly<Record<string, SettingsTab>> = {
  general: "general",
  "portfolio-review": "ai",
  "alert-rules": "alert-rules",
  "data-collection": "data-collection",
  // Schedules are rows of Data collection.
  "scheduled-jobs": "data-collection",
  "tv-dashboard": "tv-dashboard",
  entities: "ownership",
  "task-hub": "task-projects",
  installation: "installation",
  members: "members",
};

/** Rows with an anchor of their own: the hash is kept, so the row scrolls into
 * view once its tab is open. */
const ROW_TAB: Readonly<Record<string, SettingsTab>> = { clock: "general", budget: "general" };

/**
 * Where an address with a hash belongs, or null when it is already there. An
 * old section hash moves to its tab, a row's hash to the tab that draws the
 * row, and the data-source catalog, which ships with the product rather than
 * being a setting, to Integrations.
 */
export function settingsHashDestination(hash: string, tab: SettingsTab): string | null {
  const id = hash.slice(1);
  if (id === "data-sources") return "/integrations";
  const section = SECTION_TAB[id];
  if (section !== undefined) return settingsPath(section);
  const row = ROW_TAB[id];
  return row !== undefined && row !== tab ? `${settingsPath(row)}${hash}` : null;
}

const GROUP = {
  general: "Workspace", members: "Workspace", agents: "Workspace", ai: "Workspace",
  "alert-rules": "Monitoring", notifications: "Monitoring", "data-collection": "Monitoring", "tv-dashboard": "Monitoring",
  ownership: "Administration", "task-projects": "Administration", "customer-workspaces": "Administration", installation: "Administration",
} satisfies Record<SettingsTab, string>;

export function SettingsTabs({ shown, current }: { shown: readonly SettingsTab[]; current: SettingsTab }) {
  const navigate = useNavigate();
  const tabs: TabSpec[] = shown.map((key) => {
    const Icon = TAB_ICON[key];
    return {
      group: GROUP[key], key, to: settingsPath(key), label: TAB_LABEL[key], end: key === "general",
      glyph: <Icon aria-hidden className="order-first size-4 shrink-0" />,
    };
  });
  return <>
    <select aria-label="Settings section" className={fieldClass + " min-h-11 w-full @4xl:hidden"}
      value={settingsPath(current)} onChange={event => navigate(event.target.value)}>
      {[...new Set(tabs.map(tab => tab.group))].map(group => <optgroup key={group} label={group}>
        {tabs.filter(tab => tab.group === group).map(tab => <option key={tab.key} value={tab.to}>{tab.label}</option>)}
      </optgroup>)}
    </select>
    <Tabs
      className="hidden @4xl:block [&_[role=tab]]:whitespace-normal"
      label="Settings sections"
      tabs={tabs}
      idBase={SETTINGS_TAB_IDS}
      panelId={SETTINGS_TAB_PANEL_ID}
    />
  </>;
}
