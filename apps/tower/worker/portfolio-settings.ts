// The portfolio-wide settings rows out of config/constants.json: the anomaly
// rule defaults (`flag_defaults`), the monthly data cap, the operator's time
// rate and the smallest finding to show. Pure builders over injected config, shared by the asset page and
// `/settings` so a knob has one name and one owning file.

import { FINDING_FLOOR_KEY } from "@noticeos/contract/configuration";
import { FLAG_DEFAULT_META } from "../shared/tune";
import type {
  KnobFact,
  PortfolioConfig,
  PortfolioKnob,
  RulesInForce,
} from "../shared/asset-detail";
import { OWNER } from "../shared/asset-detail";

/** From `shared/tune.ts`, because a tune's stored note names the field it
 * changed and the field must read the same on `/settings` and in history. */
const KNOB_META = FLAG_DEFAULT_META;

/** The portfolio anomaly-rule defaults, as editable rows: the settings the
 * rules read, in their own order. A key an older document still holds and no
 * rule reads is not a row. */
export function buildRules(flagDefaults: Record<string, number | string>): RulesInForce {
  const knobs: KnobFact[] = Object.entries(KNOB_META)
    .filter(([key]) => flagDefaults[key] !== undefined)
    .map(([key, meta]) => {
      const value = flagDefaults[key]!;
      return {
        key,
        label: meta.label,
        jargon: meta.jargon,
        value: String(value),
        explain: meta.explain,
        owner: OWNER.constants,
        pointer: `/flag_defaults/${key}`,
        raw: value,
      };
    });
  return {
    scope: "portfolio-default",
    hasOverride: false,
    knobs,
  };
}

/** The least a finding is worth to be listed, as an editable row. */
export function findingFloorKnob(floorUsd: number): PortfolioKnob {
  return {
    key: FINDING_FLOOR_KEY,
    pointer: `/${FINDING_FLOOR_KEY}`,
    label: "Smallest finding to show",
    jargon: FINDING_FLOOR_KEY,
    value: floorUsd,
    unit: "usd",
  };
}

/** The portfolio spend cap and operator rate, as editable rows. */
export function buildPortfolio(
  monthlyCaps: { dataUsd: number },
  operatorRateUsdPerMin: number,
): PortfolioConfig {
  const knobs: PortfolioKnob[] = [
    {
      key: "monthly_caps.data_usd",
      pointer: "/monthly_caps/data_usd",
      label: "Monthly data cap",
      jargon: "monthly_caps.data_usd",
      value: monthlyCaps.dataUsd,
      unit: "usd",
    },
    {
      key: "operator_rate_usd_per_min",
      pointer: "/operator_rate_usd_per_min",
      label: "Value of your time",
      jargon: "operator_rate_usd_per_min",
      value: operatorRateUsdPerMin,
      unit: "usd_per_min",
    },
  ];
  return {
    owner: OWNER.constants,
    note: "Set once in Settings — not specific to this product.",
    knobs,
  };
}
