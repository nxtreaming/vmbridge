import { SandboxError } from "@opencoredev/sandbox-sdk";
import { child, field, filters, items, numbered, type AwsApi, type XmlNode } from "./aws-api.ts";
import type { CpuArch, MachineTrouble } from "./types.ts";

/**
 * Picks the spot machines a VM can run on: what the account's region has in the asked size, at what price, and how
 * likely AWS is to have one and leave it running.
 */

export interface SpotOffer {
  type: string;
  zone: string;
  /** USD an hour, now. */
  hourly: number;
  vcpus: number;
  memoryGb: number;
}

export interface RankedOffer extends SpotOffer {
  /** What `rankOffers` compares it by: its price, and more the likelier it is to be taken back or full. */
  cost: number;
}

export interface SpotNeed {
  cpu: number;
  memoryMb: number;
  arch: CpuArch;
  /** USD an hour. Offers above it are left out. */
  maxHourly?: number;
  /** The zones a machine can start in. Absent: all. */
  zones?: Promise<ReadonlySet<string>>;
}

export interface SpotMarket {
  /**
   * Machines of at least this size, best first. The next one is never the same type in the same zone, so a launch
   * AWS has no room for can go straight to it. Throws when the region has none.
   */
  offers(need: SpotNeed): Promise<RankedOffer[]>;
  /** AWS had no room for this offer, so for some minutes the others come first. */
  full(offer: SpotOffer): void;
}

const maxOffers = 12;
/** How long a launch waits for a source it can do without. */
const optionalMs = 3_000;
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const advisorUrl = "https://spot-bid-advisor.s3.amazonaws.com/spot-advisor-data.json";

type Kept<T> = Map<string, { value: Promise<T>; until: number }>;
type MachineType = Pick<SpotOffer, "type" | "vcpus" | "memoryGb">;

// Kept across markets, as a driver is made anew for every use. A read that failed is not kept.
const typeStore: Kept<MachineType[]> = new Map();
const priceStore: Kept<SpotOffer[]> = new Map();
const rateStore: Kept<Map<string, number>> = new Map();
const scoreStore: Kept<Map<string, number>> = new Map();
/** Until when each offer AWS had no room for counts as full, by account, region, type and zone. */
const fullUntil = new Map<string, number>();
const fullMs = 10 * minute;

function kept<T>(store: Kept<T>, key: string, ttlMs: number, read: () => Promise<T>) {
  const cached = store.get(key);
  if (cached && cached.until > Date.now()) return cached.value;
  const value = read();
  store.set(key, { value, until: Date.now() + ttlMs });
  value.catch(() => store.delete(key));
  return value;
}

/** `value`, or an empty map when it fails or is slow. A slow read goes on, so the next launch has its answer. */
async function optional(value: Promise<Map<string, number>>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Map<string, number>>((resolve) => {
    timer = setTimeout(() => resolve(new Map()), optionalMs);
  });
  try {
    return await Promise.race([value, late]);
  } catch {
    return new Map<string, number>();
  } finally {
    clearTimeout(timer);
  }
}

/** What each interruption rate adds to a price, from "<5%" a month to ">20%". */
const interruptionCost = [0, 0.1, 0.25, 0.5, 1];
const unknownRate = 2;
const unknownScore = 5;

const troubleCost = { reclaim: 0.5, no_capacity: 0.25, at_risk: 0.2 };
const troubleMs = 30 * day;

/**
 * What VM Bridge's own trouble adds to an offer's price: 50% for each time AWS took this type back in this zone, less for
 * the milder kinds (`troubleCost`). The same type in another zone counts 40% of that, another type in the same zone 10%,
 * and all of it fades to nothing over a month.
 */
function troubleShare({ type, zone }: SpotOffer, trouble: readonly MachineTrouble[], now: number) {
  let share = 0;
  for (const { at, machine, zone: where, kind } of trouble) {
    const sameType = machine.split(",")[0] === type;
    const near = sameType ? (where === zone ? 1 : 0.4) : where === zone ? 0.1 : 0;
    share += troubleCost[kind] * near * Math.max(0, 1 - (now - at) / troubleMs);
  }
  return share;
}

/**
 * The best offers first. An offer's price counts up to double by how often AWS takes its type back (`rates`, 0 to 4),
 * plus 3% for each point its zone's placement score (`scores`, 1 to 10) is short of 10, plus the share for `trouble`
 * (see `troubleShare`). Each earlier offer of the same type or in the same zone then adds 10%, so the list moves on from a
 * type or zone that turns out to be full.
 */
export function rankOffers(
  offers: SpotOffer[],
  { rates, scores, trouble = [] }: { rates: ReadonlyMap<string, number>; scores: ReadonlyMap<string, number>; trouble?: readonly MachineTrouble[] },
): RankedOffer[] {
  const now = Date.now();
  const left = offers.map((offer) => ({
    ...offer,
    cost:
      offer.hourly *
      (1 + interruptionCost[rates.get(offer.type) ?? unknownRate]!) *
      (1 + (10 - (scores.get(offer.zone) ?? unknownScore)) * 0.03) *
      (1 + troubleShare(offer, trouble, now)),
  }));
  const ranked: RankedOffer[] = [];
  while (left.length > 0 && ranked.length < maxOffers) {
    let best = 0;
    let bestCost = Number.POSITIVE_INFINITY;
    left.forEach((offer, index) => {
      const repeats = ranked.filter((earlier) => earlier.type === offer.type).length + ranked.filter((earlier) => earlier.zone === offer.zone).length;
      const spreadCost = offer.cost * (1 + repeats * 0.1);
      if (spreadCost < bestCost) {
        best = index;
        bestCost = spreadCost;
      }
    });
    ranked.push(...left.splice(best, 1));
  }
  return ranked;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The interruption rate of each Linux type in `region`, from the file behind AWS's Spot Instance Advisor page. */
export function advisorRates(file: unknown, region: string) {
  const regions = isRecord(file) ? file.spot_advisor : undefined;
  if (!isRecord(regions)) throw new Error("The spot advisor file has an unknown shape");
  const systems = regions[region];
  const rows = isRecord(systems) && isRecord(systems.Linux) ? systems.Linux : {};
  const rates = new Map<string, number>();
  for (const [type, row] of Object.entries(rows)) {
    if (isRecord(row) && typeof row.r === "number" && interruptionCost[row.r] !== undefined) rates.set(type, row.r);
  }
  return rates;
}

const accelerators = ["gpuInfo", "fpgaInfo", "inferenceAcceleratorInfo", "mediaAcceleratorInfo", "neuronInfo"];

export function spotMarket({
  api,
  region,
  account,
  trouble = () => [],
  fetch: send = (request) => fetch(request),
}: {
  api: AwsApi;
  region: string;
  account: string;
  /** See `ProviderConfig.trouble`. */
  trouble?: () => MachineTrouble[];
  /** For the advisor file. Default: the global `fetch`. */
  fetch?: (request: Request) => Promise<Response>;
}): SpotMarket {
  const place = `${account} ${region}`;

  /** The items of every page of an EC2 list. A page can be empty and still not be the last. */
  async function all(action: string, list: string, params: Record<string, string>) {
    const found: XmlNode[] = [];
    let token: string | null = null;
    do {
      const page: XmlNode = await api.ec2(action, { ...params, ...(token ? { NextToken: token } : {}) });
      found.push(...items(page, list));
      token = field(page, "nextToken");
    } while (token);
    return found;
  }

  async function readTypes(cpu: number, arch: CpuArch): Promise<MachineType[]> {
    const found = await all("DescribeInstanceTypes", "instanceTypeSet", {
      MaxResults: "100",
      ...filters({
        "processor-info.supported-architecture": [arch],
        "supported-usage-class": ["spot"],
        "supported-virtualization-type": ["hvm"],
        // AWS can only stop, rather than terminate, a spot instance whose root disk is on EBS.
        "supported-root-device-type": ["ebs"],
        "current-generation": ["true"],
        "bare-metal": ["false"],
        "burstable-performance-supported": ["false"],
        "vcpu-info.default-vcpus": [String(cpu), String(cpu * 2)],
      }),
    });
    return found
      .filter((entry) => !accelerators.some((name) => child(entry, name)))
      .map((entry) => ({
        type: field(entry, "instanceType") ?? "",
        vcpus: Number(field(child(entry, "vCpuInfo"), "defaultVCpus")),
        memoryGb: Number(field(child(entry, "memoryInfo"), "sizeInMiB")) / 1024,
      }));
  }

  async function readPrices(types: MachineType[]): Promise<SpotOffer[]> {
    const byName = new Map(types.map((entry) => [entry.type, entry]));
    const names = [...byName.keys()];
    const groups = Array.from({ length: Math.ceil(names.length / 100) }, (_, index) => names.slice(index * 100, (index + 1) * 100));
    const pages = await Promise.all(
      groups.map((group) =>
        all("DescribeSpotPriceHistory", "spotPriceHistorySet", {
          ...numbered("InstanceType", group),
          "ProductDescription.1": "Linux/UNIX",
          // From now on: AWS then answers the last change before it, which is the price in effect.
          StartTime: new Date().toISOString(),
        }),
      ),
    );
    const latest = new Map<string, { offer: SpotOffer; at: string }>();
    for (const entry of pages.flat()) {
      const machine = byName.get(field(entry, "instanceType") ?? "");
      const zone = field(entry, "availabilityZone") ?? "";
      const hourly = Number(field(entry, "spotPrice"));
      // Zones of the region itself are its name and a letter. Local and Wavelength Zones have longer names.
      if (!machine || !(hourly > 0) || !zone.startsWith(region) || zone.length !== region.length + 1) continue;
      const key = `${machine.type} ${zone}`;
      const at = field(entry, "timestamp") ?? "";
      const earlier = latest.get(key);
      if (!earlier || earlier.at < at) latest.set(key, { offer: { ...machine, zone, hourly }, at });
    }
    return [...latest.values()].map(({ offer }) => offer);
  }

  async function readRates() {
    const response = await send(new Request(advisorUrl, { signal: AbortSignal.timeout(30_000) }));
    if (!response.ok) throw new Error(`The spot advisor file answered HTTP ${response.status}`);
    return advisorRates(await response.json(), region);
  }

  /** How likely a spot request for any of `types` is to succeed, by zone name. AWS answers by zone ID. */
  async function readScores(types: string[]) {
    const [scores, zones] = await Promise.all([
      all("GetSpotPlacementScores", "spotPlacementScoreSet", {
        ...numbered("InstanceType", types),
        TargetCapacity: "1",
        SingleAvailabilityZone: "true",
        "RegionName.1": region,
      }),
      all("DescribeAvailabilityZones", "availabilityZoneInfo", {}),
    ]);
    const names = new Map(zones.map((zone) => [field(zone, "zoneId"), field(zone, "zoneName")]));
    const byZone = new Map<string, number>();
    for (const entry of scores) {
      const zone = names.get(field(entry, "availabilityZoneId"));
      const score = Number(field(entry, "score"));
      if (zone && score >= 1 && score <= 10) byZone.set(zone, score);
    }
    return byZone;
  }

  return {
    async offers({ cpu, memoryMb, arch, maxHourly, zones }) {
      const size = `${place} ${arch} ${cpu} ${memoryMb}`;
      const [rates, everywhere, usable] = await Promise.all([
        optional(kept(rateStore, place, day, readRates)),
        kept(typeStore, `${place} ${arch} ${cpu}`, day, () => readTypes(cpu, arch)).then((types) => {
          const fitting = types.filter(({ memoryGb }) => memoryGb * 1024 >= memoryMb && memoryGb * 1024 <= memoryMb * 4);
          return kept(priceStore, size, 10 * minute, () => readPrices(fitting));
        }),
        zones,
      ]);
      const priced = usable ? everywhere.filter(({ zone }) => usable.has(zone)) : everywhere;
      const machine = `spot machine with ${cpu} CPUs and ${memoryMb / 1024} GB of memory`;
      if (priced.length === 0) throw new SandboxError(`AWS has no ${machine} in ${region}`, { code: "unavailable", provider: "aws" });
      const offers = maxHourly === undefined ? priced : priced.filter(({ hourly }) => hourly <= maxHourly);
      if (offers.length === 0) {
        throw new SandboxError(`No AWS ${machine} in ${region} costs $${maxHourly} an hour or less now, your max price. Raise it in Accounts, or try again later.`, { code: "quota", provider: "aws" });
      }
      const seen = trouble();
      const candidates = [...new Set(rankOffers(offers, { rates, scores: new Map(), trouble: seen }).map(({ type }) => type))];
      // With fewer than three types AWS scores every zone low, which says nothing.
      const scores = candidates.length < 3 ? new Map<string, number>() : await optional(kept(scoreStore, size, 6 * hour, () => readScores(candidates)));
      const full = ({ type, zone }: SpotOffer) => (fullUntil.get(`${place} ${type} ${zone}`) ?? 0) > Date.now();
      const rank = (some: SpotOffer[]) => rankOffers(some, { rates, scores, trouble: seen });
      return [...rank(offers.filter((offer) => !full(offer))), ...rank(offers.filter(full))].slice(0, maxOffers);
    },

    full({ type, zone }) {
      fullUntil.set(`${place} ${type} ${zone}`, Date.now() + fullMs);
    },
  };
}
