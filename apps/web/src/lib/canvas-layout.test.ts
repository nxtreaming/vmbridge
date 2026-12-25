import { expect, test } from "bun:test";
import { arrange, arrangeStacked, columnsFor, dropSpot, movesAfterDrop, withMoves, type Card, type Place } from "./canvas-layout.ts";

const bridge: Card = { id: "bridge", width: 288, height: 66 };
const devices = (count: number): Card[] => Array.from({ length: count }, (_, i) => ({ id: `device-${i}`, width: 256, height: 68 }));
/** Heights of real cards: from no repository to three with a two-line error, in no order. */
const vms = (count: number): Card[] => Array.from({ length: count }, (_, i) => ({ id: `vm-${i}`, width: 300, height: 145 + ((i * 37) % 110) }));

const overlaps = (places: Place[]) =>
  places.flatMap((a, i) => places.slice(i + 1).filter((b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height).map((b) => [a.id, b.id]));

test("cards of any height and number never overlap", () => {
  for (const count of [0, 1, 2, 5, 13, 14, 60, 300]) {
    expect(overlaps(arrange(devices(4), bridge, vms(count)))).toEqual([]);
    expect(overlaps(arrangeStacked(devices(4), bridge, vms(count)))).toEqual([]);
  }
});

test("a few VMs stay in one column, and many spread into a shape that fits the canvas", () => {
  expect([1, 3, 4].map(columnsFor)).toEqual([1, 1, 1]);
  for (const count of [30, 100, 300]) {
    const places = arrange(devices(2), bridge, vms(count));
    const width = Math.max(...places.map((p) => p.x + p.width)) - Math.min(...places.map((p) => p.x));
    const height = Math.max(...places.map((p) => p.y + p.height)) - Math.min(...places.map((p) => p.y));
    expect(width / height).toBeGreaterThan(1.1);
    expect(width / height).toBeLessThan(2.2);
  }
});

test("wires to later columns only pass between cards", () => {
  const places = arrange(devices(2), bridge, vms(40));
  for (const { id, lane, y, height } of places) {
    if (!lane) continue;
    const crossed = places.filter((p) => {
      const along = lane.y > p.y && lane.y < p.y + p.height && lane.startX < p.x + p.width && lane.turnX > p.x;
      const down = lane.turnX > p.x && lane.turnX < p.x + p.width && lane.y < p.y + p.height && y + height / 2 > p.y;
      return along || down;
    });
    expect([id, crossed.map((p) => p.id)]).toEqual([id, []]);
  }
});

test("a moved card stays where it was put, and moves nothing else", () => {
  const places = arrange(devices(2), bridge, vms(30));
  const after = withMoves(places, { "vm-3": { x: 0, y: 900 } });
  expect(after.find((p) => p.id === "vm-3")).toMatchObject({ x: 0, y: 900 });
  expect(after.filter((p) => p.id !== "vm-3")).toEqual(places.filter((p) => p.id !== "vm-3"));
});

test("a dropped card slides off one it clips, and goes back from the middle of the grid", () => {
  const places = arrange(devices(2), bridge, vms(30));
  const last = places.at(-1)!;
  expect(dropSpot("vm-3", { x: 0, y: 900 }, places)).toEqual({ x: 0, y: 900 });
  expect(dropSpot("vm-3", { x: last.x, y: last.y + last.height - 10 }, places)).toEqual({ x: last.x, y: last.y + last.height + 16 });
  const middle = places.find((p) => p.id === "vm-12")!;
  expect(dropSpot("vm-3", { x: middle.x, y: middle.y }, places)).toBeNull();
  // Within the space it leaves it can go anywhere.
  const own = places.find((p) => p.id === "vm-3")!;
  expect(dropSpot("vm-3", { x: own.x + 10, y: own.y }, places)).toEqual({ x: own.x + 10, y: own.y });
});

test("moved cards the grid has since reached, or that meet each other, go to the nearest free spot", () => {
  const places = arrange(devices(2), bridge, vms(30));
  const target = places.find((p) => p.id === "vm-8")!;
  const spot = { x: target.x + 10, y: target.y + 10 };
  const after = withMoves(places, { "vm-3": spot, "vm-20": spot, bridge: spot, "gone-vm": spot });
  expect(overlaps(after)).toEqual([]);
  expect(after.find((p) => p.id === "vm-8")).toEqual(target);
  // One that only just touches its neighbor slides off it, not away.
  const below = { x: 0, y: 900 };
  const nudged = withMoves(places, { "vm-3": below, "vm-4": { x: 290, y: 900 } }).find((p) => p.id === "vm-4");
  expect(nudged).toMatchObject({ x: 316, y: 900 });
});

test("a drop leaves a card that made way for one that grew where it is", () => {
  const grid = arrange(devices(2), bridge, vms(6)).map((place) => (place.id === "vm-1" ? { ...place, height: 230 } : { ...place, height: 190 }));
  const moved = { "vm-1": { x: 0, y: 2000 }, "vm-2": { x: 0, y: 2210 } };
  const before = withMoves(grid, moved);
  const at = (places: typeof before, id: string) => places.find((place) => place.id === id)!;
  expect(at(before, "vm-2").y).toBe(2246);
  const after = withMoves(grid, movesAfterDrop(moved, "vm-1", { x: 400, y: 3000 }, before));
  expect(at(after, "vm-1")).toMatchObject({ x: 400, y: 3000 });
  expect(after.filter((place) => place.id !== "vm-1")).toEqual(before.filter((place) => place.id !== "vm-1"));
});
