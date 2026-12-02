import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  countIdFilter,
  countRangeOf,
  groupNameOf,
  isAttendanceCall,
  isExcludeCall,
  lookupIdFilter,
  mergeLookupFilters,
  personIdsOf,
  resolveGroupCall,
  visitCountsOf
} from "../PeopleSearchLookups.js";

describe("personIdsOf", () => {
  it("collects each personId once and drops blanks", () => {
    const rows = [{ personId: "a" }, { personId: "b" }, { personId: "a" }, { personId: null }, { personId: "" }, { id: "x" }];
    assert.deepEqual(personIdsOf(rows), ["a", "b"]);
  });
});

describe("lookupIdFilter", () => {
  it("narrows to the people a lookup found with one `in` condition", () => {
    assert.deepEqual(lookupIdFilter(["a", "b"], false), { field: "id", operator: "in", value: "a,b" });
  });

  it("matches nobody when an inclusive lookup found no one", () => {
    assert.deepEqual(lookupIdFilter([], false), { field: "id", operator: "in", value: "" });
  });

  it("matches nobody when the lookup itself failed, whichever way the question went", () => {
    assert.deepEqual(lookupIdFilter(null, false), { field: "id", operator: "in", value: "" });
    assert.deepEqual(lookupIdFilter(null, true), { field: "id", operator: "in", value: "" });
  });

  it("excludes the people a negative lookup found with one `notIn` condition", () => {
    assert.deepEqual(lookupIdFilter(["a", "b"], true), { field: "id", operator: "notIn", value: "a,b" });
  });

  it("excludes nobody when a negative lookup found no one", () => {
    assert.equal(lookupIdFilter([], true), null);
  });
});

describe("mergeLookupFilters", () => {
  it("keeps the model's filters and adds one id condition per lookup so lookups AND together", () => {
    const merged = mergeLookupFilters(
      [{ field: "gender", operator: "equals", value: "Female" }],
      [
        { exclude: false, personIds: ["a", "b", "c"] },
        { exclude: true, personIds: ["c"] },
        { exclude: true, personIds: [] }
      ]
    );
    assert.deepEqual(merged, [
      { field: "gender", operator: "equals", value: "Female" },
      { field: "id", operator: "in", value: "a,b,c" },
      { field: "id", operator: "notIn", value: "c" }
    ]);
  });
});

describe("isExcludeCall", () => {
  it("reads the exclude flag the prompt asks for", () => {
    assert.equal(isExcludeCall({ exclude: true }), true);
    assert.equal(isExcludeCall({ exclude: "true" }), true);
    assert.equal(isExcludeCall({ exclude: false }), false);
    assert.equal(isExcludeCall({}), false);
  });
});

describe("groupNameOf", () => {
  it("reads the group name off a /groupmembers call that has no groupId yet", () => {
    assert.equal(groupNameOf({ path: "/groupmembers?groupName=Test%20Ministry" }), "Test Ministry");
    assert.equal(groupNameOf({ path: "/groupmembers", groupName: "Test Ministry" }), "Test Ministry");
  });

  it("leaves resolved and unrelated calls alone", () => {
    assert.equal(groupNameOf({ path: "/groupmembers?groupId=abc" }), null);
    assert.equal(groupNameOf({ path: "/funddonations/basic?startDate=2026-01-01&endDate=2026-02-01" }), null);
    assert.equal(groupNameOf({ path: "/groupmembers" }), null);
  });
});

describe("resolveGroupCall", () => {
  const groups = [{ id: "g1", name: "Test Ministry" }, { id: "g2", name: "Youth" }, { id: "g3", name: "Youth Leaders" }];

  it("rewrites the call to the matching group's id, ignoring case", () => {
    const call = { apiName: "MembershipApi", method: "GET", path: "/groupmembers?groupName=test%20ministry", exclude: false };
    assert.deepEqual(resolveGroupCall(call, groups), { apiName: "MembershipApi", method: "GET", path: "/groupmembers?groupId=g1", exclude: false });
  });

  it("prefers an exact name over a partial one", () => {
    assert.equal(resolveGroupCall({ path: "/groupmembers", groupName: "youth" }, groups)?.path, "/groupmembers?groupId=g2");
  });

  it("falls back to the only group whose name contains the words", () => {
    assert.equal(resolveGroupCall({ path: "/groupmembers", groupName: "leaders" }, groups)?.path, "/groupmembers?groupId=g3");
  });

  it("gives up when no group matches or several partial ones do", () => {
    assert.equal(resolveGroupCall({ path: "/groupmembers", groupName: "Choir" }, groups), null);
    assert.equal(resolveGroupCall({ path: "/groupmembers", groupName: "you" }, groups), null);
  });
});

// The #1701 test church: four people with no visits in the window, then 1, 2, 3, 4 and 6 visits.
function visits(personId: string, n: number) {
  return Array.from({ length: n }, (_, i) => ({ personId, visitDate: `2026-10-${String(i + 1).padStart(2, "0")}T00:00:00.000Z` }));
}
const rows = [...visits("p1", 1), ...visits("p2", 2), ...visits("p3", 3), ...visits("p4", 4), ...visits("p6", 6)];

describe("visitCountsOf", () => {
  it("counts each person's visits", () => {
    assert.deepEqual(Object.fromEntries(visitCountsOf(rows)), { p1: 1, p2: 2, p3: 3, p4: 4, p6: 6 });
  });

  it("counts two rows on the same day as one attendance and skips rows without a person", () => {
    const same = [
      { personId: "a", visitDate: "2026-10-04T00:00:00.000Z" },
      { personId: "a", visitDate: "2026-10-04" },
      { personId: "a", visitDate: "2026-10-11" },
      { personId: "", visitDate: "2026-10-11" },
      { visitDate: "2026-10-11" }
    ];
    assert.deepEqual(Object.fromEntries(visitCountsOf(same)), { a: 2 });
  });

  it("counts every row when rows carry no date", () => {
    assert.deepEqual(Object.fromEntries(visitCountsOf([{ personId: "a" }, { personId: "a" }])), { a: 2 });
  });
});

describe("countRangeOf", () => {
  it("reads whole numbers and numeric strings", () => {
    assert.deepEqual(countRangeOf({ maxCount: 4 }), { min: null, max: 4 });
    assert.deepEqual(countRangeOf({ minCount: "2", maxCount: " 4 " }), { min: 2, max: 4 });
  });

  it("is null when the call has no usable count", () => {
    assert.equal(countRangeOf({}), null);
    assert.equal(countRangeOf({ minCount: -1, maxCount: "lots" }), null);
    assert.equal(countRangeOf({ maxCount: 2.5 }), null);
  });
});

describe("isAttendanceCall", () => {
  it("is true only for attendance record lookups", () => {
    assert.equal(isAttendanceCall({ path: "/attendancerecords/search?startDate=2026-09-01&endDate=2026-12-01" }), true);
    assert.equal(isAttendanceCall({ path: "/groupmembers?groupId=g1" }), false);
  });
});

describe("countIdFilter", () => {
  const counts = visitCountsOf(rows);

  it("'fewer than 5 times' keeps 0 to 4 visits by dropping the people above 4", () => {
    assert.deepEqual(countIdFilter(counts, { min: null, max: 4 }), { field: "id", operator: "notIn", value: "p6" });
  });

  it("'between 2 and 4 times' keeps exactly the people with 2, 3 and 4", () => {
    assert.deepEqual(countIdFilter(counts, { min: 2, max: 4 }), { field: "id", operator: "in", value: "p2,p3,p4" });
  });

  it("'at least 3 times' keeps 3 and up", () => {
    assert.deepEqual(countIdFilter(counts, { min: 3, max: null }), { field: "id", operator: "in", value: "p3,p4,p6" });
  });

  it("'at least 10 times' with nobody that high matches nobody", () => {
    assert.deepEqual(countIdFilter(counts, { min: 10, max: null }), { field: "id", operator: "in", value: "" });
  });

  it("'fewer than 10 times' with nobody above it adds no condition", () => {
    assert.equal(countIdFilter(counts, { min: null, max: 9 }), null);
  });

  it("'exactly 0 times' drops everyone who came", () => {
    assert.deepEqual(countIdFilter(counts, { min: 0, max: 0 }), { field: "id", operator: "notIn", value: "p1,p2,p3,p4,p6" });
  });

  it("matches nobody when the lookup failed or the range is backwards", () => {
    assert.deepEqual(countIdFilter(null, { min: null, max: 4 }), { field: "id", operator: "in", value: "" });
    assert.deepEqual(countIdFilter(counts, { min: 5, max: 2 }), { field: "id", operator: "in", value: "" });
  });

  it("is what mergeLookupFilters uses for a counted lookup", () => {
    const merged = mergeLookupFilters([], [{ exclude: false, personIds: [...counts.keys()], counts, range: { min: 2, max: 4 } }]);
    assert.deepEqual(merged, [{ field: "id", operator: "in", value: "p2,p3,p4" }]);
  });
});
