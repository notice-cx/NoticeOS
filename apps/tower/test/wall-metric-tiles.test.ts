// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { parseWallConfig, validateWallLayout, wallMetricTiles, withSavedWallLayout, type WallLayout, type WallMetricTile, type WallWidget } from '@shared/wall-layout';

const widget: WallWidget = { id: 'sites', type: 'sites', width: 1, settings: { assets: ['example.com'], pulseMetrics: { 'example.com': ['orders'] } } };
function layout(value: WallWidget = widget): WallLayout { return { version: 1, rows: [{ id: 'main', height: 'auto', widgets: [value] }] }; }
function checked(metrics: unknown, type = 'sites') { return validateWallLayout({ ...layout(), rows: [{ id: 'main', height: 'auto', widgets: [{ ...widget, type, settings: { metrics } }] }] }); }

describe('saved Wall metric tiles', () => {
  it('preserves the shared Portfolio row separator choice through settings, parsing and history', () => {
    const original = layout();
    const sites: WallWidget = { ...widget, settings: { ...widget.settings, rowBackground: false } };
    const changed = layout(sites);
    expect(validateWallLayout(changed)).toEqual({ ok: true, layout: changed });
    expect(validateWallLayout(layout({ ...sites, settings: { ...sites.settings, rowBackground: true } })).ok).toBe(true);
    const saved = withSavedWallLayout({ layout: original, history: [] }, changed, 'Hide row separators', '2026-10-23T00:00:00Z');
    expect(parseWallConfig(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(saved.history[0]!.layout).toEqual(original);
  });

  it('rejects non-boolean row separators and row settings on other sections', () => {
    for (const rowBackground of [null, 0, 1, 'false', [], {}]) {
      expect(validateWallLayout({ ...layout(), rows: [{ id: 'main', height: 'auto', widgets: [{ ...widget, settings: { rowBackground } }] }] }).ok).toBe(false);
    }
    for (const type of ['work', 'revenue', 'health']) {
      expect(validateWallLayout({ ...layout(), rows: [{ id: 'main', height: 'auto', widgets: [{ ...widget, type, settings: { rowBackground: false } }] }] }).ok).toBe(false);
    }
  });
  it('resolves defaults without changing legacy documents or returning shared tiles', () => {
    const before = JSON.stringify(layout());
    const tiles = wallMetricTiles(widget);
    expect(tiles.map((tile) => tile.source)).toEqual(['momentum', 'today', 'four-weeks', 'asset-work', 'product-counts']);
    tiles[0]!.title = 'Changed';
    expect(wallMetricTiles(widget)[0]!.title).toBeUndefined();
    expect(JSON.stringify(parseWallConfig({ layout: layout(), history: [] }).layout)).toBe(before);
    expect(JSON.stringify(layout())).toBe(before);
  });

  it('rejects duplicate ids, duplicate sources, unknown settings and unsupported combinations', () => {
    const tile: WallMetricTile = { id: 'today', source: 'today', display: 'compare', size: 'standard' };
    for (const metrics of [
      [tile, tile], [tile, { ...tile, id: 'other' }], [{ ...tile, source: 'decisions' }],
      [{ ...tile, display: 'cumulative' }], [{ ...tile, size: 'huge' }], [{ ...tile, icon: 'yes' }],
      [{ ...tile, title: 'x'.repeat(81) }], [{ ...tile, surprise: true }],
      [{ ...tile, source: 'product-count', display: 'number' }],
      [{ id: 'counts', source: 'product-counts', display: 'multi', size: 'standard' }, tile],
    ]) expect(checked(metrics).ok).toBe(false);
    expect(checked([], 'revenue').ok).toBe(false);
    expect(checked([{ id: 'revenue', source: 'revenue', display: 'cumulative', size: 'narrow' }], 'revenue').ok).toBe(false);
    expect(checked([{ id: 'revenue', source: 'revenue', display: 'cumulative', size: 'standard' }], 'revenue').ok).toBe(false);
    expect(checked([{ id: 'revenue', source: 'revenue', display: 'cumulative', size: 'wide' }], 'revenue').ok).toBe(true);
    expect(checked([{ id: 'revenue', source: 'revenue', display: 'number', size: 'standard' }], 'revenue').ok).toBe(true);
    expect(checked([{ id: 'done', source: 'done', display: 'cumulative', size: 'narrow' }], 'work').ok).toBe(false);
    expect(checked([tile], 'feed').ok).toBe(false);
  });
});
