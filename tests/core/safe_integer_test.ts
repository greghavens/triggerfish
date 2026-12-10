import { assertEquals } from "@std/assert";
import {
  isRecordVersion,
  isSafeIntegerInRange,
} from "../../src/core/safe_integer.ts";

const nonNumbers: readonly unknown[] = [
  undefined,
  null,
  true,
  "5",
  "0",
  [5],
  { valueOf: () => 5 },
  5n,
  0n,
  new Number(5),
];

Deno.test("isSafeIntegerInRange accepts both inclusive bounds and integers between them", () => {
  assertEquals(isSafeIntegerInRange(1, 1, 30), true);
  assertEquals(isSafeIntegerInRange(15, 1, 30), true);
  assertEquals(isSafeIntegerInRange(30, 1, 30), true);
  assertEquals(isSafeIntegerInRange(7, 7, 7), true);
});

Deno.test("isSafeIntegerInRange rejects integers just outside either bound", () => {
  assertEquals(isSafeIntegerInRange(0, 1, 30), false);
  assertEquals(isSafeIntegerInRange(31, 1, 30), false);
  assertEquals(isSafeIntegerInRange(6, 7, 7), false);
  assertEquals(isSafeIntegerInRange(8, 7, 7), false);
});

Deno.test("isSafeIntegerInRange rejects fractional values just inside the bounds", () => {
  assertEquals(isSafeIntegerInRange(1.5, 1, 30), false);
  assertEquals(isSafeIntegerInRange(29.5, 1, 30), false);
  assertEquals(isSafeIntegerInRange(0.5, 0, 1), false);
});

Deno.test("isSafeIntegerInRange accepts negative zero as zero", () => {
  assertEquals(isSafeIntegerInRange(-0, 0, 10), true);
  assertEquals(isSafeIntegerInRange(-0, 1, 10), false);
});

Deno.test("isSafeIntegerInRange rejects non-numbers, NaN, infinities and unsafe integers", () => {
  const max = Number.MAX_SAFE_INTEGER;
  for (const value of nonNumbers) {
    assertEquals(isSafeIntegerInRange(value, -max, max), false, String(value));
  }
  assertEquals(isSafeIntegerInRange(NaN, -Infinity, Infinity), false);
  assertEquals(isSafeIntegerInRange(Infinity, -Infinity, Infinity), false);
  assertEquals(isSafeIntegerInRange(-Infinity, -Infinity, Infinity), false);
  assertEquals(isSafeIntegerInRange(max + 1, 0, Infinity), false);
  assertEquals(isSafeIntegerInRange(-max - 1, -Infinity, 0), false);
});

Deno.test("isRecordVersion accepts zero through MAX_SAFE_INTEGER - 1", () => {
  assertEquals(isRecordVersion(0), true);
  assertEquals(isRecordVersion(-0), true);
  assertEquals(isRecordVersion(1), true);
  assertEquals(isRecordVersion(Number.MAX_SAFE_INTEGER - 1), true);
});

Deno.test("isRecordVersion rejects MAX_SAFE_INTEGER so the version can still be incremented", () => {
  assertEquals(isRecordVersion(Number.MAX_SAFE_INTEGER), false);
  assertEquals(isRecordVersion(Number.MAX_SAFE_INTEGER + 1), false);
});

Deno.test("isRecordVersion rejects negatives, fractions and non-numbers", () => {
  assertEquals(isRecordVersion(-1), false);
  assertEquals(isRecordVersion(0.5), false);
  assertEquals(isRecordVersion(NaN), false);
  assertEquals(isRecordVersion(Infinity), false);
  assertEquals(isRecordVersion(-Infinity), false);
  for (const value of nonNumbers) {
    assertEquals(isRecordVersion(value), false, String(value));
  }
});
