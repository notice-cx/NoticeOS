// Check product defaults and explicit synthetic panels, never an
// installation-owned config file.
import { describe, expect, it } from 'vitest';
import { SERP_PANEL_CALL_USD, serpPanelCallUsd, serpPanelReserveUsd } from '@noticeos/contract';
import shippedSerpPanel from '../../../config/serp-panel.json';

describe('the committed config files', () => {
  // How often the counter cards are read, and what the Tower ages them
  // against, is the counters job's schedule alone
  // (apps/tower/worker/counters.ts `countersCadenceHours`), so no file here has
  // a cadence to hold to the cron.

  it('tracks no search term by default', () => {
    expect(shippedSerpPanel.assets).toEqual({});
  });

  // DataForSEO's price page: two result pages, the check for replaced results
  // and a loaded AI Overview are charged one page price each.
  it('plans a tracked search at the most DataForSEO can charge for it, and reserves a whole panel at that price', () => {
    expect([serpPanelCallUsd('live', true), serpPanelCallUsd('live', false), serpPanelCallUsd('queue')]).toEqual([0.008, 0.006, 0.0024]);
    // The weekly collection buys through the queue. A person's own press is asked live.
    expect([SERP_PANEL_CALL_USD, serpPanelReserveUsd(31), serpPanelReserveUsd(31, 'live')]).toEqual([0.0024, 0.1488, 0.496]);
  });
});
