import { expect, it } from "vitest";
import { idToUuid, legacyId, newId, normalizeId, uuidToUlid } from "../src/ids.js";

it("maps ULIDs to all 128 stored bits, rejects overflow and generates sorted IDs", () => {
  const ulid = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const uuid = "01563e3a-b5d3-d676-4c61-efb99302bd5b";
  expect(idToUuid(ulid)).toBe(uuid.replaceAll("-", ""));
  expect(uuidToUlid(uuid)).toBe(ulid);
  expect(normalizeId(ulid.toLowerCase(), "item")).toBe(ulid);
  expect(normalizeId(`itm_${uuid}`, "item")).toBe(ulid);
  expect(normalizeId(`ver_${uuid}`, "item")).toBeNull();
  expect(idToUuid("80000000000000000000000000")).toBeNull();
  expect(idToUuid("01ARZ3NDEKTSV4RRFFQ69G5FAI")).toBeNull();
  const issued = Array.from({ length: 10 }, () => newId("item"));
  expect(issued).toEqual([...new Set(issued)].sort());
  expect(legacyId("item", ulid)).toBe(`itm_${uuid}`);
});
