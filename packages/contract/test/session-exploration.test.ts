import { describe, expect, it } from 'vitest';
import { PulseEnvelope } from '../src/schema';
import { readSessionExplorationReport, readSessionExplorationReports, type SessionExplorationReport } from '../src/session-exploration.mjs';
const now = new Date('2026-10-26T12:00:00Z');
function report(date = '2026-10-25'): SessionExplorationReport {
  return {schemaVersion:1, source:'first-party', journeyId:'explore', journeyVersion:1, definitionId:'sections-v1', date, timeZone:'UTC', sessionTimeoutMinutes:30, sessions:100,
    surfaces:[{id:'guides',label:'Guides'},{id:'recipes',label:'Recipes'}], paths:[{surfaces:['guides'],sessions:50,ending:'exit'},{surfaces:['guides','recipes','guides'],sessions:40,ending:'exit'},{surfaces:['recipes'],sessions:10,ending:'unknown'}]};
}
const envelope = (sessionExploration: unknown) => ({asset:'example.com',generatedAt:'2026-10-26T01:00:00Z',capabilities:[],metrics:{},sessionExploration});
describe('session aggregate contract', () => {
  it('accepts optional reports through the existing envelope without changing ordinary reports', () => {
    expect(PulseEnvelope.parse(envelope([report()])).sessionExploration).toEqual([report()]);
    const {sessionExploration: _, ...ordinary}=envelope([]); expect(PulseEnvelope.parse(ordinary)).toEqual(ordinary);
  });
  it('preserves repeated sections as positions within one mutually exclusive session path', () => {
    expect(readSessionExplorationReport(report())?.paths[1]).toEqual({surfaces:['guides','recipes','guides'],sessions:40,ending:'exit'});
  });
  it.each([
    {sessions:99}, {sessions:-1}, {sessions:1.5}, {sessions:Number.MAX_SAFE_INTEGER}, {date:'2026-02-30'}, {timeZone:'Unknown/Zone'}, {journeyVersion:0}, {source:'ga4'},
    {paths:[{surfaces:['missing'],sessions:1,ending:'exit'}]}, {paths:[{surfaces:[],sessions:1,ending:'exit'}]}, {paths:[{surfaces:['guides','guides'],sessions:1,ending:'exit'}]}, {paths:[{surfaces:['guides'],sessions:1,ending:'bounce'}]},
    {paths:[{surfaces:['guides'],sessions:1,ending:'exit',sessionId:'secret'}]}, {surfaces:[{id:'https://example.com?a=secret',label:'Guides'}]}, {rawEvents:[]},
  ])('rejects malformed, overcounted or raw data %j', change => {expect(PulseEnvelope.safeParse(envelope([{...report(),...change}])).success).toBe(false);});
  it('rejects duplicate buckets/days and bounds path depth/count/category count', () => {
    const r=report(); expect(readSessionExplorationReport({...r,paths:[r.paths[0],r.paths[0]]})).toBeNull();
    expect(readSessionExplorationReports([r,r])).toBeNull();
    expect(readSessionExplorationReport({...r,paths:[{surfaces:Array(9).fill('guides'),sessions:1,ending:'exit'}]})).toBeNull();
    expect(readSessionExplorationReport({...r,paths:Array(129).fill(r.paths[0])})).toBeNull();
    expect(readSessionExplorationReport({...r,surfaces:Array.from({length:33},(_,i)=>({id:`s${i}`,label:`Section ${i}`}))})).toBeNull();
  });
  it('closes local days after the inactivity timeout, including a DST boundary', () => {
    const r={...report('2026-11-01'),timeZone:'America/New_York'};
    expect(readSessionExplorationReports([r],'2026-11-02T05:29:59Z')).toBeNull();
    expect(readSessionExplorationReports([r],'2026-11-02T05:30:00Z')).toEqual([r]);
    expect(readSessionExplorationReports([report('2026-10-26')],now.toISOString())).toBeNull();
  });
});
