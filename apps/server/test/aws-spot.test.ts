import { describe, expect, test } from "bun:test";
import { parseXml, type AwsApi } from "../src/providers/aws-api.ts";
import { advisorRates, rankOffers, spotMarket, type SpotOffer } from "../src/providers/aws-spot.ts";
import type { MachineTrouble } from "../src/providers/types.ts";

const offer = (type: string, zone: string, hourly: number): SpotOffer => ({ type, zone, hourly, vcpus: 4, memoryGb: 16 });
const names = (offers: SpotOffer[]) => offers.map(({ type, zone }) => `${type} ${zone}`);

describe("rankOffers", () => {
  const rates = new Map([["steady", 0], ["taken", 4]]);
  const none = new Map<string, number>();

  test("a type AWS often takes back loses to a steady one unless it is far cheaper", () => {
    expect(rankOffers([offer("taken", "a", 0.06), offer("steady", "a", 0.1)], { rates, scores: none })[0]?.type).toBe("steady");
    expect(rankOffers([offer("taken", "a", 0.04), offer("steady", "a", 0.1)], { rates, scores: none })[0]?.type).toBe("taken");
  });

  test("a type with no known rate ranks between steady and often taken back", () => {
    const ranked = rankOffers([offer("taken", "a", 0.1), offer("unknown", "b", 0.1), offer("steady", "c", 0.1)], { rates, scores: none });
    expect(ranked.map(({ type }) => type)).toEqual(["steady", "unknown", "taken"]);
  });

  test("a zone with a poor score loses to a good one at about the same price", () => {
    const scores = new Map([["a", 1], ["b", 9]]);
    expect(names(rankOffers([offer("steady", "a", 0.1), offer("steady", "b", 0.11)], { rates, scores }))).toEqual(["steady b", "steady a"]);
  });

  const days = (count: number) => Date.now() - count * 24 * 3_600_000;
  const trouble = (kind: MachineTrouble["kind"], type: string, zone: string, at = days(0)): MachineTrouble => ({ kind, machine: `${type}, spot`, zone, at });

  test("trouble counts most for the same type and zone, less for the type elsewhere, little for another type there", () => {
    const offers = [offer("m1", "a", 0.1), offer("m1", "b", 0.1), offer("m2", "a", 0.1), offer("m2", "b", 0.1)];
    const ranked = rankOffers(offers, { rates: none, scores: none, trouble: [trouble("reclaim", "m1", "a")] });
    const order = ranked.toSorted((a, b) => a.cost - b.cost);
    expect(names(order)).toEqual(["m2 b", "m2 a", "m1 b", "m1 a"]);
    expect(order[3]!.cost / order[0]!.cost).toBeCloseTo(1.5, 3);
  });

  test("trouble fades over a month, and a warning counts less than a machine taken back", () => {
    const cost = (seen: MachineTrouble[]) => rankOffers([offer("m1", "a", 0.1)], { rates: none, scores: none, trouble: seen })[0]!.cost;
    const costs = [[], [trouble("at_risk", "m1", "a")], [trouble("reclaim", "m1", "a", days(5))], [trouble("reclaim", "m1", "a")]].map(cost);
    expect(costs).toEqual(costs.toSorted((a, b) => a - b));
    expect(new Set(costs).size).toBe(4);
    expect(cost([trouble("reclaim", "m1", "a", days(31))])).toBe(costs[0]!);
  });

  test("moves on to other types and zones, and stops at twelve", () => {
    const offers = ["m1", "m2", "m3", "m4", "m5"].flatMap((type) => ["a", "b", "c"].map((zone) => offer(type, zone, 0.1)));
    const ranked = rankOffers(offers, { rates: none, scores: none });
    expect(ranked).toHaveLength(12);
    expect(new Set(names(ranked)).size).toBe(12);
    expect(new Set(ranked.slice(0, 3).map(({ type }) => type)).size).toBe(3);
    expect(new Set(ranked.slice(0, 3).map(({ zone }) => zone)).size).toBe(3);
  });
});

test("advisorRates keeps the region's Linux types and refuses an unknown shape", () => {
  const file = { spot_advisor: { "us-east-1": { Linux: { "m6a.xlarge": { s: 52, r: 1 }, odd: { r: 9 }, broken: null }, Windows: { "m5.xlarge": { r: 0 } } } } };
  expect([...advisorRates(file, "us-east-1")]).toEqual([["m6a.xlarge", 1]]);
  expect(advisorRates(file, "eu-west-1").size).toBe(0);
  expect(() => advisorRates("<html>", "us-east-1")).toThrow();
});

const machine = (type: string, memoryGb: number, extra = "") =>
  `<item><instanceType>${type}</instanceType><vCpuInfo><defaultVCpus>4</defaultVCpus></vCpuInfo><memoryInfo><sizeInMiB>${memoryGb * 1024}</sizeInMiB></memoryInfo>${extra}</item>`;
const price = (type: string, zone: string, usd: number, at = "2026-01-01T00:00:00.000Z") =>
  `<item><instanceType>${type}</instanceType><spotPrice>${usd}</spotPrice><timestamp>${at}</timestamp><availabilityZone>${zone}</availabilityZone></item>`;

type Answer = (params: Record<string, string>) => string | Promise<string>;
let accounts = 0;

/** A market on a new account, so nothing kept for another test is seen. */
function fakeMarket({ answers = {}, advisor }: { answers?: Record<string, Answer>; advisor?: () => Promise<Response> } = {}) {
  const calls: { action: string; params: Record<string, string> }[] = [];
  const defaults: Record<string, Answer> = {
    DescribeInstanceTypes: ({ NextToken }) =>
      NextToken
        ? `<instanceTypeSet>${machine("m7a.xlarge", 16)}${machine("g5.xlarge", 16, "<gpuInfo/>")}</instanceTypeSet>`
        : `<instanceTypeSet>${machine("m6a.xlarge", 16)}${machine("m7i.xlarge", 16)}${machine("c6a.xlarge", 8)}${machine("x2.xlarge", 128)}</instanceTypeSet><nextToken>more</nextToken>`,
    DescribeSpotPriceHistory: ({ NextToken }) =>
      NextToken
        ? `<spotPriceHistorySet>${price("m6a.xlarge", "us-east-1b", 0.07)}${price("m7i.xlarge", "us-east-1a", 0.06)}${price("m7a.xlarge", "us-east-1a", 0.08)}${price("m7a.xlarge", "us-east-1-bos-1a", 0.01)}</spotPriceHistorySet><nextToken/>`
        : `<spotPriceHistorySet>${price("m6a.xlarge", "us-east-1a", 0.07, "2026-01-02T00:00:00.000Z")}${price("m6a.xlarge", "us-east-1a", 0.01)}</spotPriceHistorySet><nextToken>more</nextToken>`,
    GetSpotPlacementScores: () =>
      "<spotPlacementScoreSet><item><availabilityZoneId>use1-az1</availabilityZoneId><score>2</score></item><item><availabilityZoneId>use1-az2</availabilityZoneId><score>9</score></item></spotPlacementScoreSet>",
    DescribeAvailabilityZones: () =>
      "<availabilityZoneInfo><item><zoneId>use1-az1</zoneId><zoneName>us-east-1a</zoneName></item><item><zoneId>use1-az2</zoneId><zoneName>us-east-1b</zoneName></item></availabilityZoneInfo>",
  };
  const api: AwsApi = {
    ec2: async (action, params = {}) => {
      calls.push({ action, params });
      return parseXml(`<Response>${await (answers[action] ?? defaults[action]!)(params)}</Response>`);
    },
    sendSshKey: () => Promise.reject(new Error("not used")),
    products: () => Promise.reject(new Error("not used")),
    quotas: () => Promise.reject(new Error("not used")),
  };
  let downloads = 0;
  const options = {
    api,
    region: "us-east-1",
    account: `account-${++accounts}`,
    fetch: () => {
      downloads++;
      return advisor?.() ?? Promise.resolve(Response.json({ spot_advisor: { "us-east-1": { Linux: { "m6a.xlarge": { r: 1 }, "m7i.xlarge": { r: 4 }, "m7a.xlarge": { r: 1 } } } } }));
    },
  };
  return { market: () => spotMarket(options), calls, count: (action: string) => calls.filter((call) => call.action === action).length, downloads: () => downloads };
}

const size = { cpu: 4, memoryMb: 16 * 1024, arch: "x86_64" as const };

describe("spotMarket", () => {
  test("offers the fitting machines at their current price, the zone with room first", async () => {
    const fake = fakeMarket();
    const offers = await fake.market().offers(size);
    expect(offers[0]).toMatchObject({ type: "m6a.xlarge", zone: "us-east-1b", hourly: 0.07, vcpus: 4, memoryGb: 16 });
    expect(names(offers).sort()).toEqual(["m6a.xlarge us-east-1a", "m6a.xlarge us-east-1b", "m7a.xlarge us-east-1a", "m7i.xlarge us-east-1a"]);
    expect(offers.find(({ type, zone }) => type === "m6a.xlarge" && zone === "us-east-1a")?.hourly).toBe(0.07);
    expect(offers.at(-1)?.type).toBe("m7i.xlarge");
  });

  test("zones a machine cannot start in take no place among the offers", async () => {
    const cheap = Array.from({ length: 14 }, (_, index) => `m${index}.xlarge`);
    const fake = fakeMarket({
      answers: {
        DescribeInstanceTypes: () => `<instanceTypeSet>${[...cheap, "dear.xlarge"].map((type) => machine(type, 16)).join("")}</instanceTypeSet>`,
        DescribeSpotPriceHistory: () => `<spotPriceHistorySet>${cheap.map((type) => price(type, "us-east-1a", 0.01)).join("")}${price("dear.xlarge", "us-east-1b", 0.9)}</spotPriceHistorySet>`,
      },
    });
    expect(names(await fake.market().offers(size))).not.toContain("dear.xlarge us-east-1b");
    expect(names(await fake.market().offers({ ...size, zones: Promise.resolve(new Set(["us-east-1b"])) }))).toEqual(["dear.xlarge us-east-1b"]);
  });

  test("asks AWS once for launches close together", async () => {
    const fake = fakeMarket();
    await Promise.all([fake.market().offers(size), fake.market().offers(size)]);
    await fake.market().offers(size);
    expect(fake.count("DescribeInstanceTypes")).toBe(2);
    expect(fake.count("DescribeSpotPriceHistory")).toBe(2);
    expect(fake.count("GetSpotPlacementScores")).toBe(1);
    expect(fake.downloads()).toBe(1);
  });

  test("ARM machines are asked for and kept apart from x86_64 ones", async () => {
    const fake = fakeMarket({ answers: { DescribeInstanceTypes: (params) => `<instanceTypeSet>${machine(Object.values(params).includes("arm64") ? "m8g.xlarge" : "m6a.xlarge", 16)}</instanceTypeSet>`, DescribeSpotPriceHistory: (params) => `<spotPriceHistorySet>${price(params["InstanceType.1"]!, "us-east-1a", 0.05)}</spotPriceHistorySet>` } });
    for (const [arch, type] of [["x86_64", "m6a.xlarge"], ["arm64", "m8g.xlarge"], ["x86_64", "m6a.xlarge"]] as const) {
      expect(names(await fake.market().offers({ ...size, arch }))).toEqual([`${type} us-east-1a`]);
    }
    expect(fake.count("DescribeInstanceTypes")).toBe(2);
  });

  test("an offer AWS had no room for comes last for a while, in the next launch too", async () => {
    const fake = fakeMarket();
    const [best] = await fake.market().offers(size);
    fake.market().full(best!);
    const offers = await fake.market().offers(size);
    expect(offers).toHaveLength(4);
    expect(names(offers).at(-1)).toBe(names([best!])[0]!);
  });

  test("leaves out what costs more than the max price, and names it when nothing is left", async () => {
    const fake = fakeMarket();
    expect(names(await fake.market().offers({ ...size, maxHourly: 0.06 }))).toEqual(["m7i.xlarge us-east-1a"]);
    await expect(fake.market().offers({ ...size, maxHourly: 0.05 })).rejects.toThrow("costs $0.05 an hour or less now, your max price");
  });

  test("goes on without the advisor and the scores, and asks for them again next time", async () => {
    const refuse = () => Promise.reject(new Error("You are not authorized to perform this operation."));
    const fake = fakeMarket({ answers: { GetSpotPlacementScores: refuse }, advisor: () => Promise.resolve(new Response("no", { status: 503 })) });
    expect((await fake.market().offers(size))[0]?.type).toBe("m7i.xlarge");
    await fake.market().offers(size);
    expect(fake.count("GetSpotPlacementScores")).toBe(2);
    expect(fake.downloads()).toBe(2);
  });

  test("a launch does not wait for scores that never come", async () => {
    const fake = fakeMarket({ answers: { GetSpotPlacementScores: () => new Promise<string>(() => {}) } });
    const started = Date.now();
    expect(await fake.market().offers(size)).toHaveLength(4);
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  test("a failed price read is not kept", async () => {
    let failing = true;
    const prices = `<spotPriceHistorySet>${price("m6a.xlarge", "us-east-1a", 0.07)}</spotPriceHistorySet>`;
    const fake = fakeMarket({ answers: { DescribeSpotPriceHistory: () => (failing ? Promise.reject(new Error("AWS is down")) : prices) } });
    await expect(fake.market().offers(size)).rejects.toThrow("AWS is down");
    failing = false;
    expect(names(await fake.market().offers(size))).toEqual(["m6a.xlarge us-east-1a"]);
  });

  test("says so when the region has no such machine", async () => {
    const fake = fakeMarket({ answers: { DescribeInstanceTypes: () => "<instanceTypeSet/>" } });
    await expect(fake.market().offers(size)).rejects.toThrow("AWS has no spot machine with 4 CPUs and 16 GB of memory in us-east-1");
    expect(fake.count("DescribeSpotPriceHistory")).toBe(0);
  });
});
