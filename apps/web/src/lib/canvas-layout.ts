export interface Point {
  x: number;
  y: number;
}

export interface Card {
  id: string;
  width: number;
  height: number;
}

/** The way to a card past the first column: along the gap above its row, then down the gap on its left. */
export interface Lane {
  /** Where the wire joins the gap above the row, left of the first column. */
  startX: number;
  y: number;
  turnX: number;
}

export type Place = Card & Point & { lane?: Lane };

const deviceGap = 20;
const bridgeX = 380;
const vmsX = 780;
const vmWidth = 300;
const columnGap = 44;
const rowGap = 28;
/** What a VM card is usually tall. Only picks the number of columns, so cards keep theirs when one of them grows. */
const usualHeight = 190;
/** The canvas is about this much wider than tall. */
const aspect = 1.6;
/** Kept free around a card the user moved. */
const clearance = 16;

/** As many columns as let the whole graph show largest: one for a few VMs, more as they add up. */
export function columnsFor(count: number) {
  // What the graph needs of the canvas, in canvas heights.
  const extent = (columns: number) => Math.max((vmsX + columns * (vmWidth + columnGap)) / aspect, Math.ceil(count / columns) * (usualHeight + rowGap));
  let columns = 1;
  while (extent(columns + 1) < extent(columns)) columns++;
  return columns;
}

/** Tops of cards under each other, and where the last one ends. */
function stack(heights: number[], gap: number) {
  let end = -gap;
  const tops = heights.map((height) => {
    const top = end + gap;
    end = top + height;
    return top;
  });
  return { tops, end: Math.max(end, 0) };
}

/** Devices on the left, the bridge, then VMs in rows as tall as their tallest card. All centered on y = 0. */
export function arrange(devices: Card[], bridge: Card, vms: Card[]): Place[] {
  const left = stack(devices.map((card) => card.height), deviceGap);
  const columns = columnsFor(vms.length);
  const rowHeights = Array.from({ length: Math.ceil(vms.length / columns) }, (_, row) => Math.max(...vms.slice(row * columns, (row + 1) * columns).map((card) => card.height)));
  const rows = stack(rowHeights, rowGap);
  return [
    ...devices.map((card, index) => ({ ...card, x: 0, y: left.tops[index]! - left.end / 2 })),
    { ...bridge, x: bridgeX, y: -bridge.height / 2 },
    ...vms.map((card, index) => {
      const column = index % columns;
      const x = vmsX + column * (vmWidth + columnGap);
      const y = rows.tops[Math.floor(index / columns)]! - rows.end / 2;
      return { ...card, x, y, lane: column > 0 ? { startX: vmsX - columnGap / 2, y: y - rowGap / 2, turnX: x - columnGap / 2 } : undefined };
    }),
  ];
}

/** One column for phones: devices from the top, the bridge under them, then VMs, indented so connections fit on the left. */
export function arrangeStacked(devices: Card[], bridge: Card, vms: Card[]): Place[] {
  const above = stack(devices.map((card) => card.height), 16);
  const bridgeY = above.end + 40;
  const vmsY = bridgeY + bridge.height + 40;
  const below = stack(vms.map((card) => card.height), rowGap);
  return [
    ...devices.map((card, index) => ({ ...card, x: 48, y: above.tops[index]! })),
    { ...bridge, x: 0, y: bridgeY },
    ...vms.map((card, index) => ({ ...card, x: 48, y: vmsY + below.tops[index]! })),
  ];
}

/** The free spot for a card nearest to where it should go: right there, or beside the cards in its way. */
export function nearestFree(card: Card, wanted: Point, taken: Place[]): Point {
  const byTop = taken.toSorted((a, b) => a.y - b.y);
  const byBottom = taken.toSorted((a, b) => b.y + b.height - (a.y + a.height));
  // The nearest free spot touches what is in its way, so its x is the wanted one or beside some card.
  const xs = new Set([wanted.x, ...taken.flatMap((other) => [other.x - card.width - clearance, other.x + other.width + clearance])]);
  let best = wanted;
  let bestDistance = Infinity;
  for (const x of xs) {
    if (Math.abs(x - wanted.x) >= bestDistance) continue;
    const inWay = (y: number, other: Place) =>
      x < other.x + other.width + clearance && other.x < x + card.width + clearance && y < other.y + other.height + clearance && other.y < y + card.height + clearance;
    // At this x, down past every card in the way, and up past them.
    let down = wanted.y;
    for (const other of byTop) if (inWay(down, other)) down = other.y + other.height + clearance;
    let up = wanted.y;
    for (const other of byBottom) if (inWay(up, other)) up = other.y - card.height - clearance;
    for (const y of [down, up]) {
      const distance = Math.hypot(x - wanted.x, y - wanted.y);
      if (distance >= bestDistance) continue;
      best = { x, y };
      bestDistance = distance;
    }
  }
  return best;
}

/** Where a card the user drops goes: there, or just beside a card it lands on. Null when all around is taken. */
export function dropSpot(id: string, wanted: Point, places: Place[]): Point | null {
  const card = places.find((place) => place.id === id);
  if (!card) return null;
  const spot = nearestFree(card, wanted, places.filter((place) => place.id !== id));
  return Math.hypot(spot.x - wanted.x, spot.y - wanted.y) <= card.width ? spot : null;
}

/** The moves to keep once a card is dropped. The others stay where they show, which may be beside where they were left. */
export function movesAfterDrop(moved: Record<string, Point>, id: string, spot: Point, places: Place[]): Record<string, Point> {
  const others = places.filter((place) => place.id in moved && place.id !== id).map(({ id, x, y }) => [id, { x, y }] as const);
  return { ...Object.fromEntries(others), [id]: spot };
}

/**
 * Puts the cards the user moved where they left them. The others keep their places, and the one a card moved away from
 * stays empty, so moving a card never shifts the rest. Where another card has come to be since, the moved one makes way.
 */
export function withMoves(places: Place[], moved: Record<string, Point>): Place[] {
  const settled = new Map(places.filter((place) => !(place.id in moved)).map((place) => [place.id, place]));
  const byId = new Map(places.map((place) => [place.id, place]));
  // The latest move comes last, so of two that meet it is the one that makes way.
  for (const [id, wanted] of Object.entries(moved)) {
    const place = byId.get(id);
    if (place) settled.set(id, { ...place, ...nearestFree(place, wanted, [...settled.values()]), lane: undefined });
  }
  return places.map((place) => settled.get(place.id)!);
}
