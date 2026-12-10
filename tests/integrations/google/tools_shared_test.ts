/**
 * Google Workspace shared argument helper tests.
 *
 * Pins the exact coercion behaviour of readOptionalNumber,
 * readOptionalString, and parseCommaSeparated for edge-case tool arguments.
 *
 * @module
 */

import { assert, assertEquals } from "@std/assert";
import {
  parseCommaSeparated,
  readOptionalNumber,
  readOptionalString,
} from "../../../src/integrations/google/tools_shared.ts";

// ─── readOptionalNumber ─────────────────────────────────────────────────────

Deno.test("readOptionalNumber: returns finite numbers unchanged", () => {
  assertEquals(readOptionalNumber(5, 10), 5);
  assertEquals(readOptionalNumber(0, 10), 0);
  assertEquals(readOptionalNumber(-3, 10), -3);
  assertEquals(readOptionalNumber(2.5, 10), 2.5);
});

Deno.test("readOptionalNumber: preserves -0", () => {
  assert(Object.is(readOptionalNumber(-0, 10), -0));
});

Deno.test("readOptionalNumber: returns non-finite numbers unchanged", () => {
  assert(Number.isNaN(readOptionalNumber(NaN, 10)));
  assertEquals(readOptionalNumber(Infinity, 10), Infinity);
  assertEquals(readOptionalNumber(-Infinity, 10), -Infinity);
});

Deno.test("readOptionalNumber: returns the fallback for missing values", () => {
  assertEquals(readOptionalNumber(undefined, 10), 10);
  assertEquals(readOptionalNumber(null, 20), 20);
});

Deno.test("readOptionalNumber: returns the fallback for non-number values", () => {
  assertEquals(readOptionalNumber("5", 10), 10);
  assertEquals(readOptionalNumber("", 10), 10);
  assertEquals(readOptionalNumber(true, 10), 10);
  assertEquals(readOptionalNumber([7], 10), 10);
  assertEquals(readOptionalNumber({ valueOf: () => 3 }, 10), 10);
  assertEquals(readOptionalNumber(new Number(5), 10), 10);
  assertEquals(readOptionalNumber(5n, 10), 10);
});

// ─── readOptionalString ─────────────────────────────────────────────────────

Deno.test("readOptionalString: returns strings unchanged", () => {
  assertEquals(readOptionalString("a@b"), "a@b");
  assertEquals(readOptionalString("5"), "5");
  assertEquals(readOptionalString(""), "");
  assertEquals(readOptionalString("  "), "  ");
});

Deno.test("readOptionalString: returns undefined for missing values", () => {
  assertEquals(readOptionalString(undefined), undefined);
  assertEquals(readOptionalString(null), undefined);
});

Deno.test("readOptionalString: returns undefined for non-string values", () => {
  assertEquals(readOptionalString(5), undefined);
  assertEquals(readOptionalString(NaN), undefined);
  assertEquals(readOptionalString(false), undefined);
  assertEquals(readOptionalString(["a"]), undefined);
  assertEquals(readOptionalString({ toString: () => "a" }), undefined);
  assertEquals(readOptionalString(new String("a")), undefined);
});

// ─── parseCommaSeparated ────────────────────────────────────────────────────

Deno.test("parseCommaSeparated: splits, trims, and drops empty entries", () => {
  assertEquals(parseCommaSeparated("a, b,,c "), ["a", "b", "c"]);
  assertEquals(parseCommaSeparated("a,\tb\n,c"), ["a", "b", "c"]);
  assertEquals(parseCommaSeparated(" a "), ["a"]);
});

Deno.test("parseCommaSeparated: returns an empty array for empty or whitespace strings", () => {
  assertEquals(parseCommaSeparated(""), []);
  assertEquals(parseCommaSeparated("  "), []);
  assertEquals(parseCommaSeparated(" , ,,"), []);
});

Deno.test("parseCommaSeparated: returns undefined for non-string values", () => {
  assertEquals(parseCommaSeparated(undefined), undefined);
  assertEquals(parseCommaSeparated(null), undefined);
  assertEquals(parseCommaSeparated(0), undefined);
  assertEquals(parseCommaSeparated(NaN), undefined);
  assertEquals(parseCommaSeparated(["a,b"]), undefined);
  assertEquals(parseCommaSeparated(new String("a,b")), undefined);
});
