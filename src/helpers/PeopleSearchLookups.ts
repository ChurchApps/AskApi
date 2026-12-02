import { PeopleSearchFilter } from "./PeopleSearchFilters.js";

// One "additional API call" the model asked for, with the people-search extras the prompt defines.
export interface LookupCall {
  apiName?: string;
  method?: string;
  path?: string;
  fields?: unknown;
  // True when the question is negative ("hasn't attended", "not in the choir"): the people found are excluded.
  exclude?: boolean | string;
  // The model only knows a group by name; the controller resolves it to a groupId before the call runs.
  groupName?: string;
  // Attendance only: how many times a person attended in the window ("fewer than 5" → maxCount 4).
  minCount?: number | string;
  maxCount?: number | string;
}

export interface CountRange {
  min: number | null;
  max: number | null;
}

// personIds is null when the lookup could not be run or resolved. counts is set for an attendance
// lookup that carries a count range: visits per person, people never seen counting as 0.
export interface LookupResult {
  exclude: boolean;
  personIds: string[] | null;
  counts?: Map<string, number> | null;
  range?: CountRange | null;
}

export function isExcludeCall(call: LookupCall): boolean {
  return call?.exclude === true || call?.exclude === "true";
}

export function personIdsOf(rows: unknown[]): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    const id = (row as { personId?: unknown })?.personId;
    if (typeof id === "string" && id !== "") ids.add(id);
  }
  return [...ids];
}

function countOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : null;
  if (typeof value === "string" && /^\s*\d+\s*$/.test(value)) return parseInt(value, 10);
  return null;
}

// The count range the model put on a call, or null when it gave none (or nothing usable).
export function countRangeOf(call: LookupCall): CountRange | null {
  const min = countOf(call?.minCount);
  const max = countOf(call?.maxCount);
  if (min === null && max === null) return null;
  return { min, max };
}

export function isAttendanceCall(call: LookupCall): boolean {
  return String(call?.path || "").toLowerCase().startsWith("/attendancerecords");
}

// Times each person attended. Rows for the same person on the same day are one attendance
// (someone checked into two services or a group and a service that morning still came once).
export function visitCountsOf(rows: unknown[]): Map<string, number> {
  const days = new Map<string, Set<string>>();
  const counts = new Map<string, number>();
  rows.forEach((row, i) => {
    const r = row as { personId?: unknown; visitDate?: unknown };
    if (typeof r?.personId !== "string" || r.personId === "") return;
    const day = r.visitDate ? String(r.visitDate).substring(0, 10) : `row${i}`;
    let seen = days.get(r.personId);
    if (!seen) days.set(r.personId, (seen = new Set()));
    if (seen.has(day)) return;
    seen.add(day);
    counts.set(r.personId, (counts.get(r.personId) || 0) + 1);
  });
  return counts;
}

// A count question as one id condition. People with no visits never appear in the rows, so:
//  - a range that needs at least one visit keeps the people whose count is inside it (`in`);
//  - a range that allows zero visits drops the people above the maximum (`notIn`), which keeps
//    everyone else, the zero-visit people included, without loading the whole church.
export function countIdFilter(counts: Map<string, number> | null, range: CountRange): PeopleSearchFilter | null {
  if (counts === null) return { field: "id", operator: "in", value: "" };
  const min = range.min ?? 0;
  const max = range.max;
  if (max !== null && max < min) return { field: "id", operator: "in", value: "" };
  if (min >= 1) {
    const ids = [...counts].filter(([, n]) => n >= min && (max === null || n <= max)).map(([id]) => id);
    return { field: "id", operator: "in", value: ids.join(",") };
  }
  if (max === null) return null;
  const above = [...counts].filter(([, n]) => n > max).map(([id]) => id);
  return above.length === 0 ? null : { field: "id", operator: "notIn", value: above.join(",") };
}

// The people-search Api takes `in` / `notIn` as a comma list and matches it as a set, so one
// condition per lookup is enough and several lookups narrow each other.
//  - a question we could not answer (failed call, unknown group) must never fall through to the
//    whole church, so it becomes `id in ""`, which matches nobody;
//  - a negative question whose lookup found nobody excludes nobody, so it adds no condition.
export function lookupIdFilter(personIds: string[] | null, exclude: boolean): PeopleSearchFilter | null {
  if (personIds === null) return { field: "id", operator: "in", value: "" };
  if (!exclude) return { field: "id", operator: "in", value: personIds.join(",") };
  if (personIds.length === 0) return null;
  return { field: "id", operator: "notIn", value: personIds.join(",") };
}

export function mergeLookupFilters<T extends PeopleSearchFilter>(filters: T[], lookups: LookupResult[]): PeopleSearchFilter[] {
  const result: PeopleSearchFilter[] = [...filters];
  for (const lookup of lookups) {
    const filter = lookup.range ? countIdFilter(lookup.counts ?? null, lookup.range) : lookupIdFilter(lookup.personIds, lookup.exclude);
    if (filter) result.push(filter);
  }
  return result;
}

function queryOf(path: string): URLSearchParams {
  const idx = path.indexOf("?");
  return new URLSearchParams(idx === -1 ? "" : path.substring(idx + 1));
}

// The group name on a /groupmembers call that still needs a groupId; null for any other call.
export function groupNameOf(call: LookupCall): string | null {
  const path = String(call?.path || "");
  const pathname = path.split("?")[0].toLowerCase();
  if (pathname !== "/groupmembers") return null;
  const query = queryOf(path);
  if (query.has("groupId") || query.has("groupIds")) return null;
  const name = (query.get("groupName") ?? call.groupName ?? "").trim();
  return name === "" ? null : name;
}

// Exact name first (ignoring case), then the one group whose name contains the words. Ambiguity is a miss.
export function resolveGroupCall(call: LookupCall, groups: { id?: string; name?: string }[]): LookupCall | null {
  const wanted = groupNameOf(call)?.toLowerCase();
  if (!wanted) return null;
  const named = (groups || []).filter((g) => typeof g?.id === "string" && g.id !== "" && typeof g?.name === "string");
  let match = named.find((g) => g.name!.trim().toLowerCase() === wanted);
  if (!match) {
    const partial = named.filter((g) => g.name!.toLowerCase().includes(wanted));
    if (partial.length === 1) match = partial[0];
  }
  if (!match) return null;
  const { groupName: _groupName, ...rest } = call;
  return { ...rest, path: `/groupmembers?groupId=${encodeURIComponent(match.id!)}` };
}
