import { expect } from "vitest";
import type { WorkspaceStore } from "@noticeos/postgres";

export interface PreferenceRow { workspace_id: string; preference_id: number; person_id: string; name: string; value: unknown }

/** `noticeos.person_preferences` for one workspace, in memory: a save adds a
 * row and a read answers the newest one of the person and name asked for. Any
 * other statement fails the test, so no route here can reach a task. */
export function memoryPreferences(workspaceId = "0000000a-0000-4000-8000-00000000000a") {
  const rows: PreferenceRow[] = [];
  const locks: string[] = [];
  const nameIn = (sql: string) => /'(view|return)'/u.exec(sql)?.[1] ?? "";
  const tx = {
    workspaceId,
    async query(sql: string, params: readonly unknown[] = []) {
      if (sql.includes("pg_advisory_xact_lock")) { locks.push(String(params[0])); return []; }
      expect(sql).toMatch(/FROM noticeos\.person_preferences/);
      return rows.filter((row) => row.workspace_id === params[0] && row.person_id === params[1] && row.name === nameIn(sql))
        .sort((a, b) => b.preference_id - a.preference_id).slice(0, 1).map((row) => ({ value: row.value }));
    },
    async execute(sql: string, params: readonly unknown[] = []) {
      expect(sql).toMatch(/INSERT INTO noticeos\.person_preferences/);
      rows.push({ workspace_id: String(params[0]), preference_id: rows.length + 1, person_id: String(params[1]), name: nameIn(sql), value: JSON.parse(String(params[2])) });
      return 1;
    },
  };
  const run = async <T>(work: (t: typeof tx) => Promise<T>) => work(tx);
  return { rows, locks, store: { read: run, write: run } as unknown as Pick<WorkspaceStore, "read" | "write"> };
}
