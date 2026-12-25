// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { parseWallConfig, sameWallLayout, validateWallLayout, withSavedWallLayout, type WallLayout } from '@shared/wall-layout';

function layout(tileTransparency?: number): WallLayout {
  return { version: 1, rows: [{ id: 'main', height: 'auto', widgets: [{ id: 'sites', type: 'sites', width: 1 }, { id: 'revenue', type: 'revenue', width: 1 }] }], ...(tileTransparency === undefined ? {} : { tileTransparency }) };
}

describe('Wall tile transparency', () => {
  it.each([-1, 101, .5, NaN, Infinity, '50', null, true, {}, []])('rejects invalid transparency %s', value => {
    expect(validateWallLayout({ ...layout(), tileTransparency: value }).ok).toBe(false);
  });

  it.each([0, 40, 100])('round-trips transparency %s through parsing, saving and version history', value => {
    const initial = layout();
    const changed = layout(value);
    expect(validateWallLayout(changed)).toEqual({ ok: true, layout: changed });
    const config = withSavedWallLayout({ layout: initial, history: [] }, changed, 'Adjust tile background', '2026-10-23T00:00:00Z');
    expect(parseWallConfig(JSON.parse(JSON.stringify(config)))).toEqual(config);
    // An explicit zero draws what an absent one does, so it is not a new version.
    expect(config.history.map(version => version.layout)).toEqual(value > 0 ? [initial] : []);
  });

  it('preserves legacy absence while treating explicit zero as the same visible layout', () => {
    const initial = layout();
    expect(parseWallConfig({ layout: initial, history: [] }).layout).toEqual(initial);
    expect(sameWallLayout(initial, layout(0))).toBe(true);
    expect(sameWallLayout(initial, layout(1))).toBe(false);
  });
});
