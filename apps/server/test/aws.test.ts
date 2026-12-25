import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { awsApi, onDemandPrice, parseXml } from "../src/providers/aws-api.ts";
import { awsPermissions, awsPolicy, awsSetup } from "../src/providers/aws-setup.ts";
import type { RankedOffer, SpotMarket, SpotNeed } from "../src/providers/aws-spot.ts";
import { aws, bootScript, userData, type AwsOptions } from "../src/providers/aws.ts";
import { sdkDriver } from "../src/providers/sdk.ts";
import { isNoCapacity, isTakenBack } from "../src/providers/types.ts";
import { sizeOf } from "../src/providers/index.ts";
import type { SshTarget, Transport } from "../src/providers/ssh.ts";

interface FakeInstance {
  id: string;
  state: string;
  type?: string;
  platform?: string;
  spot?: boolean;
  /** The type of the spot request it came from. */
  spotRequest?: "one-time" | "persistent";
  /** Its spot request's status code. Default: fulfilled. */
  spotStatus?: string;
  publicIp?: string;
  /** When it last started, which EC2 moves on every start. */
  launchTime?: string;
  /** The security groups on its primary network interface. Default: its own group, "sg-own". */
  groups?: string[];
  tags: Record<string, string>;
  /** Why it was terminated. */
  stateReason?: string;
}

interface FakeRequest {
  id: string;
  state: string;
  instanceId?: string;
  createTime?: string;
  tags: Record<string, string>;
}

interface FakeImage {
  id: string;
  name?: string;
  state: string;
  sizeGb: number;
  /** Default: x86_64. */
  arch?: string;
}

interface FakeGroup {
  name: string;
  vpc: string;
  /** Inbound rules, as protocol, ports and range. */
  rules: { protocol: string; from: string; to: string; cidr: string }[];
}

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function instanceXml(instance: FakeInstance) {
  const tags = Object.entries(instance.tags).map(([key, value]) => `<item><key>${xml(key)}</key><value>${xml(value)}</value></item>`);
  return `<item>
    <instanceId>${instance.id}</instanceId>
    <instanceType>${instance.type ?? "t3.large"}</instanceType>
    <instanceState><code>16</code><name>${instance.state}</name></instanceState>
    <placement><availabilityZone>us-east-1a</availabilityZone></placement>
    ${instance.publicIp ? `<ipAddress>${instance.publicIp}</ipAddress>` : ""}
    <privateIpAddress>10.0.0.5</privateIpAddress>
    <platformDetails>${instance.platform ?? "Linux/UNIX"}</platformDetails>
    ${instance.spot ? "<instanceLifecycle>spot</instanceLifecycle>" : ""}
    ${instance.spotRequest ? `<spotInstanceRequestId>sir-${instance.id}</spotInstanceRequestId>` : ""}
    <architecture>arm64</architecture>
    <launchTime>${instance.launchTime ?? "2026-12-01T10:00:00.000Z"}</launchTime>
    ${instance.stateReason ? `<stateReason><code>${instance.stateReason}</code><message>${instance.stateReason}</message></stateReason>` : ""}
    <vpcId>vpc-1</vpcId>
    <networkInterfaceSet><item>
      <networkInterfaceId>eni-${instance.id}</networkInterfaceId>
      <attachment><deviceIndex>0</deviceIndex></attachment>
      <groupSet>${(instance.groups ?? ["sg-own"]).map((id) => `<item><groupId>${id}</groupId><groupName>${id === "sg-vmbridge" ? "vmbridge-ssh" : "default"}</groupName></item>`).join("")}</groupSet>
    </item></networkInterfaceSet>
    <tagSet>${tags.join("")}</tagSet>
  </item>`;
}

const tagSet = (tags: Record<string, string>) => `<tagSet>${Object.entries(tags).map(([key, value]) => `<item><key>${xml(key)}</key><value>${xml(value)}</value></item>`).join("")}</tagSet>`;

const awsError = (code: string) => new Response(`<Response><Errors><Error><Code>${code}</Code><Message>${code}</Message></Error></Errors></Response>`, { status: 400 });

/**
 * A fake EC2 and Price List API over `instances` and security `groups`. Started instances run on the next read,
 * stopped ones stop. Actions in `refused` fail as AWS does without the permission.
 */
function fakeAws(instances: FakeInstance[], groups = new Map<string, FakeGroup>(), refused: string[] = []) {
  const actions: { action: string; params: URLSearchParams }[] = [];
  /** The error code StartInstances fails with, such as when AWS has no capacity. */
  const control = {
    startError: null as string | null,
    /** Why RunInstances fails, by its parameters. Null: it does not. */
    runError: (_params: URLSearchParams): string | null => null,
    /** Runs as an image is saved. */
    onImage: () => {},
    /** The root disk of every instance, in GiB. */
    diskGb: 100,
    /** AWS deletes an image and fails to delete its snapshot with it. */
    snapshotKept: false,
    /** Why DeleteSnapshot fails. */
    snapshotError: null as string | null,
    /** When a disk was made from an image, if one was. */
    restoredAt: null as string | null,
  };
  const requests: FakeRequest[] = [];
  /** Service Quotas' answers, by action and request status. A string is the error it fails with. */
  const quotas: Record<string, unknown> = {};
  const quotaCalls: { action: string; input: Record<string, unknown> }[] = [];
  const images: FakeImage[] = [{ id: "ami-ubuntu", state: "available", sizeGb: 8 }];
  const deletedSnapshots: string[] = [];
  const fetch = async (request: Request) => {
    const host = new URL(request.url).host;
    const body = await request.text();
    if (host.startsWith("api.pricing")) {
      const { Filters } = JSON.parse(body) as { Filters: { Field: string; Value: string }[] };
      const storage = Filters.some((filter) => filter.Field === "productFamily");
      const price = storage ? "0.08" : "0.0832";
      const product = { terms: { OnDemand: { a: { priceDimensions: { b: { pricePerUnit: { USD: price } } } } } } };
      return Response.json({ PriceList: [JSON.stringify(product)] });
    }
    if (host.startsWith("servicequotas.")) {
      const [api, action = ""] = request.headers.get("x-amz-target")!.split(".");
      const input = JSON.parse(body) as Record<string, unknown>;
      quotaCalls.push({ action, input });
      expect([host, api, input.ServiceCode, input.QuotaCode]).toEqual(["servicequotas.us-east-1.amazonaws.com", "ServiceQuotasV20190624", "ec2", "L-34B43A08"]);
      const answer = quotas[input.Status ? `${action} ${input.Status}` : action] ?? {};
      return typeof answer === "string" ? Response.json({ __type: answer, message: answer }, { status: 400 }) : Response.json(answer);
    }
    const params = new URLSearchParams(body);
    const action = params.get("Action") ?? "";
    actions.push({ action, params });
    const ids = [...params].filter(([key]) => key.startsWith("InstanceId.") || key.startsWith("ResourceId.")).map(([, value]) => value);
    const byId = (id: string) => instances.find((entry) => entry.id === id)!;
    const filters = new Map<string, string[]>();
    for (const [key, value] of params) {
      const match = /^Filter\.(\d+)\.Name$/.exec(key);
      if (match) filters.set(value, [...params].filter(([name]) => name.startsWith(`Filter.${match[1]}.Value.`)).map(([, entry]) => entry));
    }
    if (refused.includes(action)) return awsError("UnauthorizedOperation");
    /** The tags a call gives what it makes of `kind`. */
    const tagsFor = (kind: string) => {
      const index = [...params].find(([key, value]) => /^TagSpecification\.\d+\.ResourceType$/.test(key) && value === kind)?.[0].split(".")[1];
      const tags: Record<string, string> = {};
      for (let tag = 1; index && params.has(`TagSpecification.${index}.Tag.${tag}.Key`); tag++) {
        tags[params.get(`TagSpecification.${index}.Tag.${tag}.Key`)!] = params.get(`TagSpecification.${index}.Tag.${tag}.Value`)!;
      }
      return tags;
    };
    if (action === "DescribeSubnets") {
      return new Response(`<R><subnetSet>${["a", "b"].map((zone) => `<item><subnetId>subnet-${zone}</subnetId><vpcId>vpc-1</vpcId><availabilityZone>us-east-1${zone}</availabilityZone></item>`).join("")}</subnetSet></R>`);
    }
    if (action === "RunInstances") {
      const error = control.runError(params);
      // A request EC2 could not fill because of its price stays open.
      if (error === "SpotMaxPriceTooLow") requests.push({ id: `sir-open${requests.length}`, state: "open", tags: tagsFor("spot-instances-request") });
      if (error) return awsError(error);
      const id = `i-new${instances.length}`;
      instances.push({ id, state: "pending", type: params.get("InstanceType")!, spot: true, spotRequest: "persistent", publicIp: "203.0.113.20", groups: ["sg-vmbridge"], tags: tagsFor("instance") });
      requests.push({ id: `sir-${id}`, state: "active", instanceId: id, tags: tagsFor("spot-instances-request") });
      return new Response(`<R><instancesSet><item><instanceId>${id}</instanceId></item></instancesSet></R>`);
    }
    if (action === "CancelSpotInstanceRequests") {
      const cancelled = [...params].filter(([key]) => key.startsWith("SpotInstanceRequestId.")).map(([, id]) => id);
      for (const request of requests) if (cancelled.includes(request.id)) request.state = "cancelled";
    }
    if (action === "TerminateInstances") {
      for (const id of ids) {
        byId(id).state = "terminated";
        // As AWS does: a persistent request that outlives its instance launches another.
        const request = requests.find((entry) => entry.instanceId === id);
        if (request?.state === "active") Object.assign(request, { state: "open", instanceId: undefined });
      }
      return new Response(`<R><instancesSet>${ids.map((id) => `<item><instanceId>${id}</instanceId><currentState><name>shutting-down</name></currentState></item>`).join("")}</instancesSet></R>`);
    }
    if (action === "CreateImage") {
      const id = `ami-${images.length}`;
      images.push({ id, name: params.get("Name")!, state: "pending", sizeGb: control.diskGb });
      control.onImage();
      return new Response(`<R><imageId>${id}</imageId></R>`);
    }
    if (action === "DescribeImages") {
      const named = (image: FakeImage) => (params.get("Owner.1") === "self" ? Boolean(image.name?.startsWith(filters.get("name")![0]!.replace("*", ""))) : image.id === "ami-ubuntu");
      const shown = images.filter((image) => (filters.has("image-id") ? filters.get("image-id")!.includes(image.id) : named(image)) && (filters.get("state") ?? [image.state]).includes(image.state));
      const answer = shown.map(
        (image) =>
          `<item><imageId>${image.id}</imageId><imageState>${image.state}</imageState><architecture>${image.arch ?? "x86_64"}</architecture><rootDeviceName>/dev/sda1</rootDeviceName><creationDate>2026-12-01T00:00:00.000Z</creationDate><blockDeviceMapping><item><deviceName>/dev/sda1</deviceName><ebs><snapshotId>snap-${image.id}</snapshotId><volumeSize>${image.sizeGb}</volumeSize></ebs></item></blockDeviceMapping></item>`,
      );
      for (const image of images) if (image.state === "pending") image.state = "available";
      return new Response(`<R><imagesSet>${answer.join("")}</imagesSet></R>`);
    }
    if (action === "DeregisterImage") {
      const id = params.get("ImageId")!;
      images.splice(images.findIndex((image) => image.id === id), 1);
      const deleted = params.get("DeleteAssociatedSnapshots") === "true" && !control.snapshotKept;
      if (deleted) deletedSnapshots.push(`snap-${id}`);
      return new Response(`<R><return>true</return><deleteSnapshotResultSet><item><snapshotId>snap-${id}</snapshotId><returnCode>${deleted ? "success" : "internal-error"}</returnCode></item></deleteSnapshotResultSet></R>`);
    }
    if (action === "DeleteSnapshot") {
      if (control.snapshotError) return awsError(control.snapshotError);
      // AWS refuses to delete a snapshot an image still uses.
      if (images.some((image) => `snap-${image.id}` === params.get("SnapshotId"))) return awsError("InvalidSnapshot.InUse");
      deletedSnapshots.push(params.get("SnapshotId")!);
    }
    if (action === "ModifyVolume") control.diskGb = Number(params.get("Size"));
    if (action === "DescribeVolumesModifications") return new Response("<R><volumeModificationSet><item><modificationState>optimizing</modificationState></item></volumeModificationSet></R>");
    const rule = () => ({
      protocol: params.get("IpPermissions.1.IpProtocol")!,
      from: params.get("IpPermissions.1.FromPort")!,
      to: params.get("IpPermissions.1.ToPort")!,
      cidr: params.get("IpPermissions.1.IpRanges.1.CidrIp") ?? params.get("IpPermissions.1.Ipv6Ranges.1.CidrIpv6")!,
    });
    const same = (a: FakeGroup["rules"][number], b: FakeGroup["rules"][number]) => a.protocol === b.protocol && a.from === b.from && a.to === b.to && a.cidr === b.cidr;
    if (action === "DescribeSecurityGroups") {
      const shown = [...groups].filter(([, group]) => filters.get("group-name")!.includes(group.name) && filters.get("vpc-id")!.includes(group.vpc));
      const permissions = (group: FakeGroup) =>
        group.rules.map(({ protocol, from, to, cidr }) => {
          const range = cidr.includes(":") ? `<ipv6Ranges><item><cidrIpv6>${cidr}</cidrIpv6></item></ipv6Ranges>` : `<ipRanges><item><cidrIp>${cidr}</cidrIp></item></ipRanges>`;
          return `<item><ipProtocol>${protocol}</ipProtocol><fromPort>${from}</fromPort><toPort>${to}</toPort>${range}</item>`;
        });
      const answer = shown.map(([id, group]) => `<item><groupId>${id}</groupId><groupName>${group.name}</groupName><ipPermissions>${permissions(group).join("")}</ipPermissions></item>`);
      return new Response(`<R><securityGroupInfo>${answer.join("")}</securityGroupInfo></R>`);
    }
    if (action === "CreateSecurityGroup") {
      if (groups.has("sg-vmbridge")) return awsError("InvalidGroup.Duplicate");
      groups.set("sg-vmbridge", { name: params.get("GroupName")!, vpc: params.get("VpcId")!, rules: [] });
      return new Response("<R><groupId>sg-vmbridge</groupId></R>");
    }
    if (action === "AuthorizeSecurityGroupIngress") {
      const group = groups.get(params.get("GroupId")!)!;
      if (group.rules.some((entry) => same(entry, rule()))) return awsError("InvalidPermission.Duplicate");
      group.rules.push(rule());
    }
    if (action === "RevokeSecurityGroupIngress") {
      const group = groups.get(params.get("GroupId")!)!;
      group.rules = group.rules.filter((entry) => !same(entry, rule()));
    }
    if (action === "ModifyNetworkInterfaceAttribute") {
      const instance = instances.find((entry) => `eni-${entry.id}` === params.get("NetworkInterfaceId"))!;
      instance.groups = [...params].filter(([key]) => key.startsWith("SecurityGroupId.")).map(([, id]) => id);
    }
    if (action === "DescribeInstances") {
      const shown = instances.filter(
        (entry) =>
          (!filters.has("instance-id") || filters.get("instance-id")!.includes(entry.id)) &&
          (!filters.has("tag-key") || filters.get("tag-key")!.some((key) => key in entry.tags)) &&
          (!filters.has("instance-state-name") || filters.get("instance-state-name")!.includes(entry.state)),
      );
      const answer = `<DescribeInstancesResponse><reservationSet><item><instancesSet>${shown.map(instanceXml).join("")}</instancesSet></item></reservationSet></DescribeInstancesResponse>`;
      // Transitions finish between reads.
      for (const entry of instances) {
        if (entry.state === "pending") entry.state = "running";
        if (entry.state === "stopping") entry.state = "stopped";
      }
      return new Response(answer);
    }
    if (action === "StartInstances" && control.startError) return awsError(control.startError);
    if (action === "StartInstances") for (const id of ids) byId(id).state = "pending";
    if (action === "StopInstances") for (const id of ids) byId(id).state = "stopping";
    if (action === "CreateTags") for (const id of ids) byId(id).tags[params.get("Tag.1.Key")!] = params.get("Tag.1.Value")!;
    if (action === "DeleteTags") for (const id of ids) delete byId(id).tags[params.get("Tag.1.Key")!];
    if (action === "DescribeInstanceAttribute") {
      return new Response("<R><instanceInitiatedShutdownBehavior><value>stop</value></instanceInitiatedShutdownBehavior></R>");
    }
    if (action === "DescribeVolumes" && filters.has("snapshot-id")) {
      return new Response(`<R><volumeSet>${control.restoredAt ? `<item><volumeId>vol-new</volumeId><createTime>${control.restoredAt}</createTime></item>` : ""}</volumeSet></R>`);
    }
    if (action === "DescribeVolumes") {
      // One disk on each instance asked about.
      const owners = [...params].filter(([key]) => key.startsWith("Filter.1.Value.")).map(([, id]) => id);
      const volumes = owners.map((id) => `<item><volumeId>vol-${id}</volumeId><size>${control.diskGb}</size><volumeType>gp3</volumeType><attachmentSet><item><instanceId>${id}</instanceId></item></attachmentSet></item>`);
      return new Response(`<R><volumeSet>${volumes.join("")}</volumeSet></R>`);
    }
    if (action === "DescribeSpotInstanceRequests") {
      const own = requests
        .filter((entry) => (!filters.has("tag-key") || filters.get("tag-key")!.some((key) => key in entry.tags)) && (!filters.has("tag:vmbridge-launched") || filters.get("tag:vmbridge-launched")!.includes(entry.tags["vmbridge-launched"]!)))
        .map(
          (entry) =>
            `<item><spotInstanceRequestId>${entry.id}</spotInstanceRequestId><state>${entry.state}</state>${entry.instanceId ? `<instanceId>${entry.instanceId}</instanceId>` : ""}<createTime>${entry.createTime ?? new Date().toISOString()}</createTime>${tagSet(entry.tags)}</item>`,
        );
      if (!filters.has("instance-id")) return new Response(`<R><spotInstanceRequestSet>${own.join("")}</spotInstanceRequestSet></R>`);
      const marked = instances
        .filter((entry) => entry.spotRequest && (!filters.has("instance-id") || filters.get("instance-id")!.includes(entry.id)))
        .map(
          (entry) =>
            `<item><spotInstanceRequestId>sir-${entry.id}</spotInstanceRequestId><type>${entry.spotRequest}</type><status><code>${entry.spotStatus ?? "fulfilled"}</code></status><instanceId>${entry.id}</instanceId></item>`,
        );
      return new Response(`<R><spotInstanceRequestSet>${marked.join("")}</spotInstanceRequestSet></R>`);
    }
    if (action === "DescribeInstanceTypes") return new Response("<R><instanceTypeSet><item><memoryInfo><sizeInMiB>8192</sizeInMiB></memoryInfo></item></instanceTypeSet></R>");
    if (action === "DescribeSpotPriceHistory") {
      return new Response("<R><spotPriceHistorySet><item><spotPrice>0.031200</spotPrice></item></spotPriceHistorySet></R>");
    }
    return new Response(`<${action}Response><return>true</return></${action}Response>`);
  };
  return { control, quotas, quotaCalls, actions, groups, requests, images, deletedSnapshots, fetch, done: (name: string) => actions.filter((entry) => entry.action === name).map((entry) => [...entry.params].filter(([key]) => /^(InstanceId|ResourceId)\./.test(key)).map(([, id]) => id)).flat() };
}

type Target = (id: string) => Promise<SshTarget>;

/** Signs in as SSH would, reading where first, then answers every command with `exitCode`. */
function recordingTransport(exitCode = 0) {
  const commands: string[] = [];
  const transport = (target: Target): Transport => ({
    run: async (id, command) => {
      await target(id);
      commands.push(command);
      return { exitCode, stdout: new Uint8Array(), stderr: exitCode ? "ssh: connect to host 203.0.113.9 port 22: Operation timed out" : "" };
    },
    forward: async (_id, port) => port + 10_000,
    close: () => {},
  });
  return { commands, transport };
}

const publicKey = async () => "ssh-ed25519 AAAAvmbridge vmbridge";
const timing = { pollMs: 1, settlePollMs: 1, startMs: 1_000, sshMs: 1_000, stopMs: 1_000, imagePollMs: 1 };

/** This computer's public address, as checkip would tell it. */
let here = "198.51.100.7";
const ownAddress = async () => here;

/** Each fake account has its own access key, as what the driver keeps is kept by account. */
let accounts = 0;

const offer = (type: string, zone = "us-east-1a", vcpus = 4, cost = 0.05): RankedOffer => ({ type, zone, hourly: 0.05, vcpus, memoryGb: vcpus * 4, cost });
const marketOf = (offers: (need: SpotNeed) => RankedOffer[], full: SpotMarket["full"] = () => {}): SpotMarket => ({ offers: async (need) => offers(need), full });

function setup(instances: FakeInstance[], offers = (cpu: number, _need: SpotNeed) => [offer(`m7i.${cpu}`, "us-east-1a", cpu), offer(`m7a.${cpu}`, "us-east-1b", cpu)], more: Partial<AwsOptions> = {}) {
  const api = fakeAws(instances);
  const { commands, transport } = recordingTransport();
  const full: string[] = [];
  const market = marketOf((need) => offers(need.cpu, need), ({ type }) => full.push(type));
  const provider = aws({ accessKeyId: `AKIAFAKE${accounts++}`, market, secretAccessKey: "secret", region: "us-east-1", user: "ubuntu", fetch: api.fetch, transport, publicKey, ownAddress, timing, ...more });
  return { api, commands, full, provider };
}

const labels = { vmbridge: "b1", "sandbox-sdk": "1" };

/** An instance VM Bridge launched, holding `vm-1`. */
const launched = (more: Partial<FakeInstance> = {}): FakeInstance => ({
  id: "i-a",
  state: "running",
  spot: true,
  spotRequest: "persistent",
  publicIp: "203.0.113.1",
  tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }), "vmbridge-launched": "b1" },
  ...more,
});
/** One of the user's own, picked in an earlier version, holding `vm-1`. */
const own = (more: Partial<FakeInstance> = {}): FakeInstance => ({ id: "i-a", state: "running", tags: { Name: "dev", vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) }, ...more });
const activeRequest = (): FakeRequest => ({ id: "sir-i-a", state: "active", instanceId: "i-a", tags: launched().tags });
const size = { cpu: 4, memoryMb: 16_384 };
const done = (api: ReturnType<typeof fakeAws>, action: string) => api.actions.filter((entry) => entry.action === action).map((entry) => entry.params);

describe("launching", () => {
  test("a new VM is a persistent spot instance on Ubuntu that stops when interrupted, with its own small disk", async () => {
    const instances: FakeInstance[] = [{ id: "i-users", state: "stopped", tags: {} }];
    const { api, commands, provider } = setup(instances);
    const info = await provider.create({ key: "vm-1", labels, size });
    expect(info).toMatchObject({ id: "i-new1", key: "vm-1", labels, state: "running" });
    const [params] = done(api, "RunInstances");
    expect(Object.fromEntries(params!)).toMatchObject({
      ImageId: "ami-ubuntu",
      InstanceType: "m7i.4",
      "InstanceMarketOptions.MarketType": "spot",
      "InstanceMarketOptions.SpotOptions.SpotInstanceType": "persistent",
      "InstanceMarketOptions.SpotOptions.InstanceInterruptionBehavior": "stop",
      InstanceInitiatedShutdownBehavior: "stop",
      "MetadataOptions.HttpTokens": "required",
      "NetworkInterface.1.SubnetId": "subnet-a",
      "NetworkInterface.1.SecurityGroupId.1": "sg-vmbridge",
      "BlockDeviceMapping.1.DeviceName": "/dev/sda1",
      "BlockDeviceMapping.1.Ebs.VolumeSize": "20",
      "BlockDeviceMapping.1.Ebs.DeleteOnTermination": "true",
    });
    expect(params!.has("BlockDeviceMapping.1.Ebs.VolumeInitializationRate")).toBe(false);
    expect(Buffer.from(params!.get("UserData")!, "base64").toString()).toBe(userData(await publicKey()));
    expect(api.requests).toMatchObject([{ id: "sir-i-new1", state: "active", tags: { "vmbridge-launched": "b1" } }]);
    const boot = commands.find((command) => command.includes("authorized_keys"));
    // A service in the user data, so not in the script, which only runs once VM Bridge connects.
    expect(boot).not.toContain("vmbridge-idle");
    expect(userData("")).toContain('["systemctl","enable","--now","vmbridge-idle.service"]');
    // The instances the user has are never touched.
    expect(instances[0]).toEqual({ id: "i-users", state: "stopped", tags: {} });
  });

  test("a full machine type moves on to the next, and a request AWS left open is cancelled", async () => {
    const instances: FakeInstance[] = [];
    const { api, full, provider } = setup(instances, () => [offer("a"), offer("b"), offer("c", "us-east-1b")]);
    api.control.runError = (params) => ({ a: "InsufficientInstanceCapacity", b: "SpotMaxPriceTooLow" })[params.get("InstanceType")!] ?? null;
    const info = await provider.create({ key: "vm-1", labels, size });
    expect(done(api, "RunInstances").map((params) => [params.get("InstanceType"), params.get("NetworkInterface.1.SubnetId")])).toEqual([["a", "subnet-a"], ["b", "subnet-a"], ["c", "subnet-b"]]);
    expect(new Set(done(api, "RunInstances").map((params) => params.get("ClientToken"))).size).toBe(3);
    expect(full).toEqual(["a", "b"]);
    expect(api.requests.map((request) => [request.instanceId, request.state])).toEqual([[undefined, "cancelled"], [info.id, "active"]]);
  });

  test("no room anywhere is a wait, and never an on-demand machine", async () => {
    const { api, provider } = setup([]);
    api.control.runError = () => "InsufficientInstanceCapacity";
    expect(isNoCapacity(await provider.create({ key: "vm-1", labels, size }).catch((error: unknown) => error))).toBe(true);
    expect(done(api, "RunInstances").every((params) => params.get("InstanceMarketOptions.MarketType") === "spot")).toBe(true);
  });

  test("the account's spot limit steps down to half the size, then says how to raise it", async () => {
    const { api, provider } = setup([]);
    api.control.runError = (params) => (params.get("InstanceType") === "m7i.4" ? null : "MaxSpotInstanceCountExceeded");
    await provider.create({ key: "vm-1", labels, size: { cpu: 16, memoryMb: 65_536 } });
    expect(done(api, "RunInstances").map((params) => params.get("InstanceType"))).toEqual(["m7i.16", "m7i.8", "m7i.4"]);

    api.control.runError = () => "MaxSpotInstanceCountExceeded";
    const error = await provider.create({ key: "vm-2", labels, size }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "quota" });
    expect((error as Error).message).toContain("servicequotas");
  });

  test("asked for a size's memory, it takes half the CPUs but never less memory, and the tags do not say so", async () => {
    const instances: FakeInstance[] = [];
    const needs: SpotNeed[] = [];
    const { api, provider } = setup(instances, (_cpu, need) => {
      needs.push(need);
      return [offer("m7i.16", "us-east-1a", 16), offer("m7a.16", "us-east-1b", 16), offer("r7i.8", "us-east-1b", 8)];
    });
    const wanted = { key: "vm-1", labels: { ...labels, fullMemory: "true" }, size: { cpu: 16, memoryMb: 65_536 } };
    api.control.runError = () => "MaxSpotInstanceCountExceeded";
    await expect(provider.create(wanted)).rejects.toMatchObject({ code: "quota" });
    expect(needs).toEqual([expect.objectContaining({ cpu: 8, memoryMb: 65_536 })]);
    // The limit refused 16 vCPUs, so the other type with 16 is not tried.
    expect(done(api, "RunInstances").map((params) => params.get("InstanceType"))).toEqual(["m7i.16", "r7i.8"]);
    api.control.runError = (params) => (params.get("InstanceType") === "r7i.8" ? null : "MaxSpotInstanceCountExceeded");
    await provider.create(wanted);
    expect(JSON.stringify(instances[0]!.tags)).not.toContain("fullMemory");
  });

  test("a retried create finds the instance the first one launched", async () => {
    const instances = [launched({ state: "stopped" })];
    const { api, provider } = setup(instances);
    expect((await provider.create({ key: "vm-1", labels, size })).id).toBe("i-a");
    expect(done(api, "RunInstances")).toEqual([]);
  });

  test("a launch that fails leaves nothing that could be billed", async () => {
    const instances = [own({ id: "i-users" })];
    const api = fakeAws(instances);
    const { transport } = recordingTransport(255);
    const provider = aws({ accessKeyId: `AKIAFAKE${accounts++}`, secretAccessKey: "s", region: "us-east-1", user: "ubuntu", market: marketOf(() => [offer("a")]), fetch: api.fetch, transport, publicKey, ownAddress, timing: { ...timing, sshMs: 5 } });
    await expect(provider.create({ key: "vm-2", labels, size })).rejects.toThrow("could not sign in");
    expect(instances.map((entry) => [entry.id, entry.state])).toEqual([["i-users", "running"], ["i-new1", "terminated"]]);
    expect(api.requests.map((request) => request.state)).toEqual(["cancelled"]);
  });

  test("an instance AWS ends as it starts, for lack of room, moves on to the next type", async () => {
    const instances: FakeInstance[] = [];
    const { api, provider } = setup(instances, () => [offer("a"), offer("b")]);
    api.control.runError = (params) => {
      if (params.get("InstanceType") === "a") queueMicrotask(() => Object.assign(instances[0]!, { state: "terminated", stateReason: "Server.InsufficientInstanceCapacity" }));
      return null;
    };
    const info = await provider.create({ key: "vm-1", labels, size });
    expect(instances.find((entry) => entry.id === info.id)?.type).toBe("b");
    expect(api.requests.map((request) => request.state)).toEqual(["cancelled", "active"]);
  });

  test("a missing permission is named, and stops the launch", async () => {
    const { api, provider } = setup([]);
    api.control.runError = () => "UnauthorizedOperation";
    const error = await provider.create({ key: "vm-1", labels, size }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "auth" });
    expect((error as Error).message).toContain("ec2:RunInstances");
    expect(done(api, "RunInstances")).toHaveLength(1);
  });

  test("from an image, the disk is as large as the image's and filled ahead, or not when AWS refuses that", async () => {
    const { api, provider } = setup([]);
    api.images.push({ id: "ami-base", state: "available", sizeGb: 40 });
    const rate = "BlockDeviceMapping.1.Ebs.VolumeInitializationRate";
    api.control.runError = (params) => (params.has(rate) ? "VolumeInitializationRateLimit" : null);
    await provider.create({ key: "vm-1", labels, size, from: "us-east-1/ami-base" });
    const runs = done(api, "RunInstances");
    expect(runs.map((params) => [params.get("ImageId"), params.get("InstanceType"), params.get("BlockDeviceMapping.1.Ebs.VolumeSize"), params.get(rate)])).toEqual([
      ["ami-base", "m7i.4", "40", "300"],
      ["ami-base", "m7i.4", "40", null],
    ]);
  });

  test("only an image that is really gone reads as not found, which gives its VM up", async () => {
    const { provider } = setup([]);
    const create = (from: string) => provider.create({ key: "vm-1", labels, size, from }).catch((error: unknown) => error);
    expect(await create("us-east-1/ami-gone")).toMatchObject({ code: "not_found" });
    expect(await create("eu-west-1/ami-1")).toMatchObject({ code: "invalid_argument" });
  });
});

describe("ARM", () => {
  const byArch = (cpu: number, { arch }: SpotNeed) => [offer(`${arch === "arm64" ? "m8g" : "m7i"}.${cpu}`, "us-east-1a", cpu)];

  test("a new VM asked for on ARM gets Canonical's ARM image, stays on ARM at half the size, and is still found by its labels", async () => {
    const { api, provider } = setup([], byArch);
    api.control.runError = (params) => (params.get("InstanceType") === "m8g.4" ? null : "MaxSpotInstanceCountExceeded");
    await provider.create({ key: "vm-1", labels: { ...labels, arch: "arm64" }, size: { cpu: 8, memoryMb: 32_768 } });
    expect(done(api, "RunInstances").map((params) => params.get("InstanceType"))).toEqual(["m8g.8", "m8g.4"]);
    const image = [...done(api, "DescribeImages")[0]!.values()];
    expect(image).toContain("ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*");
    expect(image).toContain("arm64");
    expect((await provider.list({ vmbridge: "b1" })).map((entry) => entry.key)).toEqual(["vm-1"]);
  });

  test("an image decides the CPU, whatever was asked for", async () => {
    const { api, provider } = setup([], byArch);
    api.images.push({ id: "ami-arm", state: "available", sizeGb: 20, arch: "arm64" }, { id: "ami-x86", state: "available", sizeGb: 20 });
    await provider.create({ key: "vm-1", labels, size, from: "us-east-1/ami-arm" });
    await provider.create({ key: "vm-2", labels: { ...labels, arch: "arm64" }, size, from: "us-east-1/ami-x86" });
    expect(done(api, "RunInstances").map((params) => params.get("InstanceType"))).toEqual(["m8g.4", "m7i.4"]);
  });

  test.each([
    ["ARM is cheaper", 0.05, 0.04, undefined, "arm64"],
    ["both cost the same", 0.05, 0.05, undefined, "x86_64"],
    ["there is no ARM", 0.05, null, undefined, "x86_64"],
    ["the x86_64 lookup fails", null, 0.04, undefined, "x86_64"],
    ["only ARM is under the max price", null, 0.04, "0.045", "arm64"],
  ])("when %s", async (_when, x86, arm, maxHourly, expected) => {
    const offers = (_cpu: number, { arch }: SpotNeed) => {
      const cost = arch === "arm64" ? arm : x86;
      if (cost === null) throw new Error("none");
      return [offer("best", "us-east-1a", 4, cost)];
    };
    expect(await setup([], offers, { maxHourly }).provider.cheaperArch(size)).toBe(expected as "arm64" | "x86_64");
  });
});

describe("max price", () => {
  test("goes to the search and to AWS, and without one AWS gets none", async () => {
    const needs: SpotNeed[] = [];
    const offers = (_cpu: number, need: SpotNeed) => (needs.push(need), [offer("a")]);
    const limited = setup([], offers, { maxHourly: " $0.08 " });
    await limited.provider.create({ key: "vm-1", labels, size });
    const open = setup([], offers, { maxHourly: "" });
    await open.provider.create({ key: "vm-1", labels, size });
    expect(needs.map((need) => need.maxHourly)).toEqual([0.08, undefined]);
    const sent = [limited, open].map(({ api }) => done(api, "RunInstances")[0]!.get("InstanceMarketOptions.SpotOptions.MaxPrice"));
    expect(sent).toEqual(["0.08", null]);
  });

  test.each(["cheap", "$", "0", "-1", "0.001"])("%p is refused when the account is checked", async (maxHourly) => {
    await expect(setup([], undefined, { maxHourly }).provider.verify()).rejects.toThrow("must be a number of dollars above 0.001");
  });

  test("a machine whose price passed it is taken back, and one that cannot start for it is a wait", async () => {
    const stopped = (id: string, spotStatus: string) => launched({ id, spotStatus });
    const { api, provider } = setup([stopped("i-a", "instance-stopped-by-price"), stopped("i-b", "instance-terminated-by-price"), stopped("i-c", "instance-stopped-by-user")], undefined, { maxHourly: "0.05" });
    expect(await provider.reclaiming(["i-a", "i-b", "i-c"])).toEqual(new Set(["i-a", "i-b"]));

    const asleep = setup([launched({ state: "stopped" })], undefined, { maxHourly: "0.05" });
    for (const [code, takenBack] of [["IncorrectSpotRequestState", true], ["SpotMaxPriceTooLow", false]] as const) {
      asleep.api.control.startError = code;
      const error = await Promise.resolve(asleep.provider.resume!("i-a")).catch((caught: unknown) => caught);
      expect([isNoCapacity(error), isTakenBack(error)]).toEqual([true, takenBack]);
      expect((error as Error).message).toContain("your max price");
    }
    expect(done(api, "TerminateInstances")).toEqual([]);
  });
});

describe("risk", () => {
  /** Machines whose own metadata answers `status` when asked for a rebalance recommendation. */
  function withMetadata(instances: FakeInstance[]) {
    const metadata = { status: "404", exitCode: 0, asked: 0 };
    const transport = (): Transport => ({
      run: async (_id, command) => {
        if (!command.includes("recommendations/rebalance")) return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
        metadata.asked++;
        return { exitCode: metadata.exitCode, stdout: new TextEncoder().encode(metadata.status), stderr: "" };
      },
      forward: async (_id, port) => port,
      close: () => {},
    });
    return { metadata, provider: setup(instances, undefined, { transport }).provider };
  }

  test("asks an instance once a minute, and forgets the answer once it stopped", async () => {
    const { metadata, provider } = withMetadata([launched()]);
    expect([await provider.atRisk("i-a"), await provider.atRisk("i-a")]).toEqual([false, false]);
    expect(metadata.asked).toBe(1);

    const risky = withMetadata([launched()]);
    risky.metadata.status = "200";
    await risky.provider.connect("i-a");
    expect([await risky.provider.atRisk("i-a"), await risky.provider.atRisk("i-a")]).toEqual([true, true]);
    expect(risky.metadata.asked).toBe(1);
    await risky.provider.pause!("i-a");
    expect(await risky.provider.atRisk("i-a")).toBe(false);
  });

  test("an instance AWS stopped and started again is no longer at risk", async () => {
    const instances = [launched()];
    const { metadata, provider } = withMetadata(instances);
    metadata.status = "200";
    await provider.connect("i-a");
    expect(await provider.atRisk("i-a")).toBe(true);
    instances[0]!.launchTime = "2026-12-10T17:35:23.000Z";
    await provider.connect("i-a");
    expect(await provider.atRisk("i-a")).toBe(false);
  });

  test("the user's own instance is never asked, and one that does not answer is not at risk", async () => {
    const users = withMetadata([own({ spot: true })]);
    users.metadata.status = "200";
    expect(await users.provider.atRisk("i-a")).toBe(false);
    expect(users.metadata.asked).toBe(0);

    const silent = withMetadata([launched()]);
    Object.assign(silent.metadata, { status: "200", exitCode: 255 });
    expect(await silent.provider.atRisk("i-a")).toBe(false);
  });
});

describe("the account's limit", () => {
  const list = "ListRequestedServiceQuotaChangeHistoryByQuota";

  test("reads it with the largest raise asked for and not answered yet", async () => {
    const { api, provider } = setup([]);
    api.quotas.GetServiceQuota = { Quota: { Value: 32 } };
    expect(await provider.limit()).toEqual({ vcpus: 32, requested: null });
    Object.assign(api.quotas, { [`${list} PENDING`]: { RequestedQuotas: [{ DesiredValue: 64 }] }, [`${list} CASE_OPENED`]: { RequestedQuotas: [{ DesiredValue: 128 }] } });
    expect(await provider.limit()).toEqual({ vcpus: 32, requested: 128 });
  });

  test("an account that never asked has AWS's default, and a key that may not read it has none", async () => {
    const { api, provider } = setup([]);
    api.quotas.GetServiceQuota = "NoSuchResourceException";
    api.quotas[`${list} PENDING`] = "NoSuchResourceException";
    expect(await provider.limit()).toEqual({ vcpus: 5, requested: null });
    api.quotas.GetServiceQuota = "AccessDeniedException";
    expect(await provider.limit()).toBeNull();
  });

  test("asks for a raise, and says so when AWS already has a request", async () => {
    const { api, provider } = setup([]);
    await provider.raiseLimit(64);
    expect(api.quotaCalls).toEqual([{ action: "RequestServiceQuotaIncrease", input: { ServiceCode: "ec2", QuotaCode: "L-34B43A08", DesiredValue: 64 } }]);
    api.quotas.RequestServiceQuotaIncrease = "ResourceAlreadyExistsException";
    await expect(provider.raiseLimit(64)).rejects.toThrow("AWS already has a request to raise this limit");
    api.quotas.RequestServiceQuotaIncrease = "AccessDeniedException";
    await expect(provider.raiseLimit(64)).rejects.toThrow("servicequotas:RequestServiceQuotaIncrease");
  });
});

describe("deleting", () => {
  test("cancels the spot request before terminating, as AWS would launch another instance otherwise", async () => {
    const instances = [launched()];
    const { api, provider } = setup(instances);
    api.requests.push(activeRequest());
    await provider.destroy("i-a");
    const order = api.actions.map((entry) => entry.action).filter((action) => /^(Cancel|Terminate|Stop)/.test(action));
    expect(order).toEqual(["CancelSpotInstanceRequests", "TerminateInstances"]);
    expect(api.requests[0]!.state).toBe("cancelled");
  });

  test("does not terminate when the request could not be cancelled", async () => {
    const instances = [launched()];
    const api = fakeAws(instances, new Map(), ["CancelSpotInstanceRequests"]);
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", user: "ubuntu", fetch: api.fetch, transport: recordingTransport().transport, publicKey, ownAddress, timing });
    await expect(provider.destroy("i-a")).rejects.toThrow("ec2:CancelSpotInstanceRequests");
    expect(instances[0]!.state).toBe("running");
  });

  test("listing cancels old open requests with no instance, and none whose instance AWS stopped", async () => {
    const { api, provider } = setup([launched({ state: "stopped" })]);
    const createTime = "2026-12-01T10:00:00.000Z";
    const { tags } = launched();
    api.requests.push(
      { id: "sir-i-a", state: "open", createTime, tags },
      { id: "sir-stray", state: "open", createTime, tags },
      { id: "sir-new", state: "open", tags },
      { id: "sir-others", state: "open", createTime, tags: { ...tags, "vmbridge-launched": "b2" } },
    );
    await provider.list({ vmbridge: "b1" });
    await Bun.sleep(20);
    expect(api.requests.filter((request) => request.state === "cancelled").map((request) => request.id)).toEqual(["sir-stray"]);
  });

  test("deleting a VM on the user's own instance stops it and removes VM Bridge's tag, and never terminates it", async () => {
    const instances = [own()];
    const { api, provider } = setup(instances);
    await provider.destroy("i-a");
    expect(api.done("StopInstances")).toEqual(["i-a"]);
    expect(instances[0]!.tags).toEqual({ Name: "dev" });
    expect(done(api, "TerminateInstances")).toEqual([]);
  });
});

describe("images", () => {
  test("archiving saves the disk, tells it, then deletes the instance", async () => {
    const instances = [launched({ state: "stopped" })];
    const { api, provider } = setup(instances);
    api.requests.push(activeRequest());
    const states: string[] = [];
    const checkpoint = await provider.archive("i-a", () => states.push(instances[0]!.state, api.images.at(-1)!.state, api.requests[0]!.state));
    expect(checkpoint).toBe("us-east-1/ami-1");
    // As it was told: nothing deleted yet, and the image complete.
    expect(states).toEqual(["stopped", "available", "active"]);
    expect(instances[0]!.state).toBe("terminated");
    expect(api.requests[0]!.state).toBe("cancelled");
  });

  test("archiving again deletes the image an archive cut short left, and no other instance's", async () => {
    const { api, provider } = setup([launched({ state: "stopped" })]);
    api.requests.push(activeRequest());
    api.images.push({ id: "ami-left", name: "vmbridge-i-a-1", state: "available", sizeGb: 20 }, { id: "ami-other", name: "vmbridge-i-ab-1", state: "available", sizeGb: 20 });
    const checkpoint = await provider.archive("i-a", () => {});
    expect(api.images.map((image) => image.id)).toEqual(["ami-ubuntu", "ami-other", checkpoint!.split("/")[1]!]);
    expect(api.deletedSnapshots).toEqual(["snap-ami-left"]);
  });

  test("an instance that started meanwhile is kept, and its image deleted", async () => {
    const instances = [launched({ state: "stopped" })];
    const { api, provider } = setup(instances);
    api.control.onImage = () => (instances[0]!.state = "running");
    const saved: string[] = [];
    expect(await provider.archive("i-a", (checkpoint) => saved.push(checkpoint))).toBeNull();
    expect(saved).toEqual([]);
    expect(instances[0]!.state).toBe("running");
    expect(api.images.map((image) => image.id)).toEqual(["ami-ubuntu"]);
    expect(api.deletedSnapshots).toEqual(["snap-ami-1"]);
  });

  test("the user's own instance and a running one are never archived", async () => {
    for (const instance of [own({ state: "stopped" }), launched()]) {
      const { api, provider } = setup([instance]);
      expect(await provider.archive("i-a", () => {})).toBeNull();
      expect(api.actions.map((entry) => entry.action)).toEqual(["DescribeInstances"]);
    }
  });

  test("an instance deleted outside VM Bridge meanwhile leaves its image, the only copy of its disk", async () => {
    const instances = [launched({ state: "stopped" })];
    const { api, provider } = setup(instances);
    api.requests.push(activeRequest());
    api.control.onImage = () => (instances[0]!.state = "terminated");
    const saved: string[] = [];
    expect(await provider.archive("i-a", (checkpoint) => saved.push(checkpoint))).toBe("us-east-1/ami-1");
    expect(saved).toEqual(["us-east-1/ami-1"]);
    expect(api.images.map((image) => image.id)).toContain("ami-1");
  });

  test("a snapshot AWS did not delete with its image is deleted after it", async () => {
    const { api, provider } = setup([]);
    api.images.push({ id: "ami-old", state: "available", sizeGb: 20 });
    api.control.snapshotKept = true;
    expect(await provider.deleteSnapshot!("us-east-1/ami-old")).toBe(true);
    expect(api.deletedSnapshots).toEqual(["snap-ami-old"]);
  });

  test("a snapshot that could not be deleted after its image is deleted on the next try", async () => {
    const { api, provider } = setup([]);
    api.images.push({ id: "ami-left", state: "available", sizeGb: 20 });
    Object.assign(api.control, { snapshotKept: true, snapshotError: "InternalError" });
    await expect(provider.deleteSnapshot!("us-east-1/ami-left")).rejects.toThrow();
    expect(api.images.map((image) => image.id)).not.toContain("ami-left");
    api.control.snapshotError = null;
    expect(await provider.deleteSnapshot!("us-east-1/ami-left")).toBe(true);
    expect(api.deletedSnapshots).toEqual(["snap-ami-left"]);
    expect(await provider.deleteSnapshot!("us-east-1/ami-left")).toBe(false);
  });

  test("lists its images with the instance each was made from", async () => {
    const image = (id: string, name: string) => `<item><imageId>${id}</imageId><name>${name}</name><creationDate>2026-12-01T00:00:00.000Z</creationDate></item>`;
    const fetch = async () => new Response(`<R><imagesSet>${image("ami-1", "vmbridge-i-0ab1-1790000000000")}${image("ami-2", "mine")}</imagesSet></R>`);
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", user: "ubuntu", fetch, publicKey });
    expect(await provider.checkpoints({ vmbridge: "b1" })).toEqual([{ id: "us-east-1/ami-1", sandboxId: "i-0ab1", createdAt: Date.parse("2026-12-01T00:00:00.000Z") }]);
  });

  test("deleting an image deletes its snapshots too, and one already gone is fine", async () => {
    const { api, provider } = setup([]);
    api.images.push({ id: "ami-old", state: "available", sizeGb: 20 });
    expect(await provider.deleteSnapshot!("us-east-1/ami-old")).toBe(true);
    expect(api.deletedSnapshots).toEqual(["snap-ami-old"]);
    expect(await provider.deleteSnapshot!("us-east-1/ami-old")).toBe(false);
  });

  test("an image stays while a disk made from it can still be filling", async () => {
    const { api, provider } = setup([]);
    api.images.push({ id: "ami-old", state: "available", sizeGb: 20 });
    api.control.restoredAt = new Date(Date.now() - 5 * 60_000).toISOString();
    await expect(provider.deleteSnapshot!("us-east-1/ami-old")).rejects.toThrow("still filling");
    expect(api.images.map((image) => image.id)).toContain("ami-old");
    expect(api.deletedSnapshots).toEqual([]);
    api.control.restoredAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    expect(await provider.deleteSnapshot!("us-east-1/ami-old")).toBe(true);
    expect(api.deletedSnapshots).toEqual(["snap-ami-old"]);
  });

  test("an image in another region is deleted there", async () => {
    const hosts: string[] = [];
    const fetch = async (request: Request) => {
      hosts.push(new URL(request.url).host);
      return new Response("<R><imagesSet/></R>");
    };
    await aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", user: "ubuntu", fetch, publicKey }).deleteSnapshot!("eu-west-1/ami-1");
    expect(hosts).toEqual(["ec2.eu-west-1.amazonaws.com"]);
  });
});

describe("disk", () => {
  /** A machine with `freeGb` free, whose file system is `fsGb`. */
  function withDisk(instance: FakeInstance, freeGb: number, diskGb: number, fsGb = diskGb - 2) {
    const api = fakeAws([instance]);
    api.control.diskGb = diskGb;
    const commands: string[] = [];
    const transport = (): Transport => ({
      run: async (_id, command) => {
        commands.push(command);
        return { exitCode: 0, stdout: new TextEncoder().encode(command.startsWith("df") ? ` ${freeGb * 1024 ** 3} ${fsGb * 1024 ** 3}\n` : ""), stderr: "" };
      },
      forward: async (_id, port) => port,
      close: () => {},
    });
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", user: "ubuntu", fetch: api.fetch, transport, publicKey, ownAddress, timing });
    return { commands, provider, sizes: () => done(api, "ModifyVolume").map((params) => params.get("Size")) };
  }

  test("grows when little is free, and looks once a minute", async () => {
    const { commands, provider, sizes } = withDisk(launched(), 4, 20);
    await provider.tend("i-a");
    await provider.tend("i-a");
    expect(sizes()).toEqual(["40"]);
    expect(commands.map((command) => command.includes("growpart"))).toEqual([false, true]);
  });

  test.each([
    ["enough is free", launched(), 6, 20, 18, false],
    ["it is as large as it may get", launched(), 1, 200, 195, false],
    ["it is the user's own", own(), 1, 20, 18, false],
    ["it grew before and only the file system did not", launched(), 1, 40, 18, true],
  ])("does not grow when %s", async (_when, instance, freeGb, diskGb, fsGb, resized) => {
    const { commands, provider, sizes } = withDisk(instance, freeGb, diskGb, fsGb);
    await provider.tend("i-a");
    expect(sizes()).toEqual([]);
    expect(commands.some((command) => command.includes("growpart"))).toBe(resized);
  });
});

describe("finding instances", () => {
  test("an instance already running when VM Bridge connects gets the boot script once", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { commands, provider } = setup(instances);
    await provider.connect("i-a");
    await provider.connect("i-a");
    expect(commands.filter((command) => command.includes("authorized_keys"))).toHaveLength(1);
  });

  test("an instance terminated outside VM Bridge reads as gone, so its VM is too", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "terminated", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { provider } = setup(instances);
    const error = await provider.connect("i-a").catch((caught: unknown) => caught);
    expect((error as SandboxError).code).toBe("not_found");
  });

  test("one VM Bridge launched that was terminated outside it has its spot request cancelled, which would launch another", async () => {
    const { api, provider } = setup([launched({ state: "terminated" })]);
    api.requests.push({ ...activeRequest(), state: "open", instanceId: undefined });
    await expect(provider.connect("i-a")).rejects.toThrow("terminated");
    expect(api.requests[0]!.state).toBe("cancelled");
  });

  test("lists and finds the instances it holds by label", async () => {
    const instances: FakeInstance[] = [
      { id: "i-a", state: "stopped", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } },
      { id: "i-b", state: "running", tags: { vmbridge: JSON.stringify({ vmbridge: "b2", "sandbox-sdk": "1", "sandbox-sdk-key": "vm-2" }) } },
      { id: "i-c", state: "running", tags: {} },
    ];
    const { provider } = setup(instances);
    const listed = await provider.list({ vmbridge: "b1" });
    // Stopped reads as paused, so the SDK wakes it rather than taking it for gone.
    expect(listed).toEqual([{ id: "i-a", key: "vm-1", labels, state: "paused", createdAt: Date.parse("2026-12-01T10:00:00.000Z") }]);
    expect((await provider.find("vm-2"))?.id).toBe("i-b");
  });
});

describe("spot capacity", () => {
  test("no capacity, or a spot instance AWS took back, is a wait rather than a failure, even after the SDK rebuilds the error", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", spot: true, spotRequest: "persistent", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const { api, provider } = setup(instances);
    const driver = sdkDriver({ id: "aws", provider, sleep: "pause" });
    const wake = () => driver.wake({ key: "vm-1", size: sizeOf("aws", "4x16"), labels, ports: [], sandboxId: "i-a", checkpoint: null }).catch((error: unknown) => error);
    for (const [code, takenBack] of [["InsufficientInstanceCapacity", false], ["IncorrectSpotRequestState", true]] as const) {
      api.control.startError = code;
      const error = await wake();
      expect(isNoCapacity(error)).toBe(true);
      expect(isTakenBack(error)).toBe(takenBack);
    }
    api.control.startError = "UnauthorizedOperation";
    expect(isNoCapacity(await wake())).toBe(false);
    api.control.startError = null;
    expect(await wake()).toMatchObject({ id: "i-a" });
  });

  test("a spot instance VM Bridge just stopped starts once AWS allows it, and does not count as taken back", async () => {
    const { api, provider } = setup([launched({ state: "stopped", stateReason: "Client.UserInitiatedShutdown" })]);
    api.control.startError = "IncorrectSpotRequestState";
    const waking = provider.resume!("i-a");
    while (done(api, "StartInstances").length < 2) await Bun.sleep(1);
    api.control.startError = null;
    await waking;
    expect((await provider.connect("i-a")).state).toBe("running");

    const reclaimed = setup([launched({ state: "stopped", stateReason: "Server.SpotInstanceShutdown" })]);
    reclaimed.api.control.startError = "IncorrectSpotRequestState";
    expect(isTakenBack(await Promise.resolve(reclaimed.provider.resume!("i-a")).catch((error: unknown) => error))).toBe(true);
  });

  test("tells which instances AWS is about to take back, from their spot requests' status", async () => {
    const instances: FakeInstance[] = [
      { id: "i-a", state: "running", spot: true, spotRequest: "persistent", spotStatus: "marked-for-stop", tags: {} },
      { id: "i-b", state: "running", spot: true, spotRequest: "persistent", tags: {} },
      { id: "i-c", state: "running", spot: true, spotRequest: "one-time", spotStatus: "instance-terminated-no-capacity", tags: {} },
      { id: "i-d", state: "running", spot: true, spotRequest: "persistent", spotStatus: "marked-for-stop", tags: {} },
    ];
    const { provider } = setup(instances);
    // Only the instances asked about: i-d is another VM Bridge's, or none's.
    expect(await provider.reclaiming(["i-a", "i-b", "i-c"])).toEqual(new Set(["i-a", "i-c"]));
    expect(await provider.reclaiming([])).toEqual(new Set());
  });

  test("an instance AWS stopped and started again on its own is set up again at its new address", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", spot: true, publicIp: "203.0.113.1", tags: { vmbridge: JSON.stringify({ ...labels, "sandbox-sdk-key": "vm-1" }) } }];
    const api = fakeAws(instances);
    const hosts: string[] = [];
    const boots = () => hosts.filter((entry) => entry.endsWith("boot")).length;
    const transport = (target: Target): Transport => ({
      run: async (id, command) => {
        const { host } = await target(id);
        hosts.push(command.includes("authorized_keys") ? `${host} boot` : host);
        return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
      },
      forward: async (_id, port) => port + 10_000,
      close: () => {},
    });
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", user: "ubuntu", fetch: api.fetch, transport, publicKey, ownAddress, timing });
    const driver = sdkDriver({ id: "aws", provider, sleep: "pause" });
    const wake = () => driver.wake({ key: "vm-1", size: sizeOf("aws", "4x16"), labels, ports: [], sandboxId: "i-a", checkpoint: null });

    const box = await wake();
    await box.run("echo hi");
    expect(boots()).toBe(1);
    expect(hosts.at(-1)).toBe("203.0.113.1");

    // AWS takes the instance back and starts it again, with a new public address, while VM Bridge waits.
    instances[0] = { ...instances[0]!, publicIp: "203.0.113.2", launchTime: "2026-12-10T17:35:23.000Z" };
    await (await wake()).run("echo hi");
    expect(boots()).toBe(2);
    expect(hosts.at(-1)).toBe("203.0.113.2");

    // Connecting again to the same start boots nothing.
    await (await wake()).run("echo hi");
    expect(boots()).toBe(2);
  });
});

describe("SSH access", () => {
  const onlyHere = (address: string) => [{ protocol: "tcp", from: "22", to: "22", cidr: `${address}/32` }];

  test("opens port 22 to this computer only, with a security group of its own, and takes it off on release", async () => {
    here = "198.51.100.7";
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.9", tags: own().tags }];
    const { api, provider } = setup(instances);
    await provider.connect("i-a");
    expect(api.groups.get("sg-vmbridge")).toEqual({ name: "vmbridge-ssh", vpc: "vpc-1", rules: onlyHere("198.51.100.7") });
    // Added to the instance's own groups, which are left as they were.
    expect(instances[0]!.groups).toEqual(["sg-own", "sg-vmbridge"]);
    // Every SSH attempt does not ask AWS again.
    expect(api.actions.filter((entry) => entry.action === "AuthorizeSecurityGroupIngress")).toHaveLength(1);
    await provider.destroy("i-a");
    expect(instances[0]!.groups).toEqual(["sg-own"]);
  });

  test("a new address of this computer replaces the old one, and anything else in the group goes", async () => {
    here = "198.51.100.8";
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.9", groups: ["sg-own", "sg-vmbridge"], tags: own().tags }];
    const api = fakeAws(
      instances,
      new Map([
        ["sg-vmbridge", { name: "vmbridge-ssh", vpc: "vpc-1", rules: [...onlyHere("198.51.100.7"), { protocol: "tcp", from: "0", to: "65535", cidr: "0.0.0.0/0" }, { protocol: "tcp", from: "22", to: "22", cidr: "::/0" }] }],
      ]),
    );
    const { transport } = recordingTransport();
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", user: "ubuntu", fetch: api.fetch, transport, publicKey, ownAddress, timing });
    await provider.connect("i-a");
    expect(api.groups.get("sg-vmbridge")!.rules).toEqual(onlyHere("198.51.100.8"));
    expect(api.actions.map((entry) => entry.action)).not.toContain("CreateSecurityGroup");
    expect(api.actions.map((entry) => entry.action)).not.toContain("ModifyNetworkInterfaceAttribute");
  });

  test("a reconnect after this computer moved to another network lets its new address in instead", async () => {
    here = "198.51.100.7";
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.9", tags: own().tags }];
    const { api, provider } = setup(instances);
    await provider.connect("i-a");
    here = "192.0.2.44";
    await provider.connect("i-a");
    expect(api.groups.get("sg-vmbridge")!.rules).toEqual(onlyHere("192.0.2.44"));
  });

  test("when port 22 cannot be opened, VM Bridge still tries SSH and says why it failed", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.9", tags: {} }];
    const api = fakeAws(instances, new Map(), ["CreateSecurityGroup"]);
    const { transport } = recordingTransport(255);
    const provider = aws({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", user: "ubuntu", fetch: api.fetch, transport, publicKey, ownAddress, timing: { ...timing, sshMs: 5 } });
    await expect(provider.connect("i-a")).rejects.toThrow("Opening port 22 to this computer failed: AWS: The access key lacks the ec2:CreateSecurityGroup permission");
  });
});

describe("prices", () => {
  test("an on-demand VM costs its type, its disks and its public address", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "running", publicIp: "203.0.113.5", tags: { Name: "dev box" } }];
    const { provider } = setup(instances);
    const disk = (100 * 0.08) / 730;
    expect(await provider.machine("i-a")).toEqual({ name: "dev box", machine: "t3.large, on-demand", zone: "us-east-1a", arch: "arm64", memoryGb: 8, runningHourly: 0.0832 + disk + 0.005, onDemandHourly: null, asleepHourly: disk, spotCapacity: null });
  });

  test("a spot VM costs the spot price, and tells what it would cost on demand", async () => {
    const instances: FakeInstance[] = [{ id: "i-a", state: "stopped", spot: true, tags: {} }];
    const machine = await setup(instances).provider.machine("i-a");
    expect(machine.name).toBeNull();
    expect(machine.machine).toBe("t3.large, spot");
    expect(machine.runningHourly).toBeCloseTo(0.0312 + (100 * 0.08) / 730, 9);
    expect(machine.onDemandHourly).toBeCloseTo(0.0832 + (100 * 0.08) / 730, 9);
  });

  test("reads the on-demand price from a Price List product", () => {
    const product = { terms: { OnDemand: { x: { priceDimensions: { y: { pricePerUnit: { USD: "0.0000000000" } }, z: { pricePerUnit: { USD: "0.1664" } } } } } } };
    expect(onDemandPrice([JSON.stringify(product)])).toBe(0.1664);
    expect(onDemandPrice([])).toBeNull();
  });
});

describe("AWS API", () => {
  test("parses EC2 XML, with entities", () => {
    const root = parseXml('<?xml version="1.0"?><A><b>x &amp; y</b><c/><d><e>1</e></d></A>');
    expect(root.name).toBe("A");
    expect(root.children.map((entry) => [entry.name, entry.text])).toEqual([["b", "x & y"], ["c", ""], ["d", ""]]);
  });

  test("a missing permission is an auth error without AWS's encoded blob", async () => {
    const fetch = async () =>
      new Response(
        "<Response><Errors><Error><Code>UnauthorizedOperation</Code><Message>You are not authorized to perform this operation. Encoded authorization failure message: abc123</Message></Error></Errors></Response>",
        { status: 403 },
      );
    const error = await awsApi({ accessKeyId: "a", secretAccessKey: "s", region: "us-east-1", fetch }).ec2("StartInstances").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).code).toBe("auth");
    expect((error as Error).message).toBe("AWS: The access key lacks the ec2:StartInstances permission. Add it to its IAM policy");
  });
});

test("the boot script runs in bash", async () => {
  const script = bootScript("ssh-ed25519 AAAA test", { idleStop: true, launched: true });
  const child = Bun.spawn(["bash", "-n", "-c", script], { stderr: "pipe" });
  expect(await child.exited).toBe(0);
});

// As root, or where /workspace exists, the script would not need sudo, or would change the real folder.
test.skipIf(process.getuid?.() === 0 || existsSync("/workspace"))("without passwordless sudo, the boot script says what to run once instead of going on", async () => {
  const home = mkdtempSync(join(tmpdir(), "vmbridge-boot-"));
  try {
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "sudo"), "#!/bin/sh\necho 'sudo: a password is required' >&2\nexit 1\n", { mode: 0o755 });
    const script = join(home, "boot.sh");
    writeFileSync(script, bootScript("ssh-ed25519 AAAA test", { idleStop: false, launched: false }));
    const child = Bun.spawn(["bash", script], { env: { ...process.env, HOME: home, PATH: `${join(home, "bin")}:${process.env.PATH}` }, stderr: "pipe" });
    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr).text()).toContain("has no passwordless sudo. Run this there once: sudo mkdir -p /workspace && sudo chown");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("the command that makes a key", () => {
  /** Runs it with a fake `aws` that answers by its first two arguments, and logs every call. */
  async function run(answers: string) {
    const dir = mkdtempSync(join(tmpdir(), "vmbridge-key-"));
    try {
      const log = join(dir, "log");
      writeFileSync(join(dir, "aws"), `#!/bin/bash\necho "$1 $2 $*" >> '${log}'\ncase "$1 $2" in\n"sts get-caller-identity") echo 123456789012 ;;\n${answers}\nesac\n`, { mode: 0o755 });
      const child = Bun.spawn(["bash", "-c", awsSetup.command], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
      const [exitCode, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      const calls = (await Bun.file(log).text()).trim().split("\n");
      return { exitCode, out, calls, did: calls.map((line) => line.split(" ")[1]) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const madeKey = `"iam create-access-key") printf 'AKIANEW\\tsecret/+1\\n' ;;`;

  test("a new account gets the policy, the user and a key", async () => {
    const { exitCode, out, calls, did } = await run(`${madeKey}\n"iam get-policy"|"iam get-user") exit 254 ;;`);
    expect(exitCode).toBe(0);
    expect(did).toEqual(["get-caller-identity", "get-policy", "create-policy", "get-user", "create-user", "attach-user-policy", "create-access-key"]);
    expect(calls[2]).toContain(JSON.stringify(awsPolicy));
    expect(calls[5]).toContain("arn:aws:iam::123456789012:policy/vmbridge");
    expect(out).toBe("\nAccess key ID:     AKIANEW\nSecret access key: secret/+1\n");
  });

  test.each([["None", false], ["v3", true]])("run again it updates the policy, and deletes a version only when AWS keeps no more (%s)", async (oldest, deletes) => {
    const { exitCode, did } = await run(`${madeKey}\n"iam list-policy-versions") echo ${oldest} ;;`);
    expect(exitCode).toBe(0);
    expect(did.includes("delete-policy-version")).toBe(deletes);
    expect(did).toContain("create-policy-version");
    expect(did).not.toContain("create-user");
  });

  test("a user with two keys is told how to delete one", async () => {
    const { exitCode, out } = await run(`"iam list-policy-versions") echo None ;;\n"iam create-access-key") exit 254 ;;\n"iam list-access-keys") printf 'AKIA1\\tAKIA2\\n' ;;`);
    expect(exitCode).toBe(1);
    expect(out).toContain("aws iam delete-access-key --user-name vmbridge --access-key-id AKIA1\naws iam delete-access-key --user-name vmbridge --access-key-id AKIA2\n");
    expect(out).not.toContain("Secret access key");
  });

  test("the policy allows every permission once, fits in a managed policy, and holds nothing the shell would end it at", () => {
    const actions = awsPolicy.Statement.flatMap((statement) => statement.Action);
    expect(actions.toSorted()).toEqual(awsPermissions.toSorted());
    expect(JSON.stringify(awsPolicy).length).toBeLessThan(6_144);
    // An interactive bash replaces "!", and a single quote would end the policy.
    expect(awsSetup.command).not.toContain("!");
    expect(JSON.stringify(awsPolicy)).not.toContain("'");
    const terminating = awsPolicy.Statement.find((statement) => statement.Action.includes("ec2:TerminateInstances"));
    expect(terminating).toMatchObject({ Condition: { Null: { "aws:ResourceTag/vmbridge-launched": "false" } } });
  });
});

test("the permissions for the docs cover every EC2 and Service Quotas action the driver and the spot market call", async () => {
  const sources = await Promise.all(["aws.ts", "aws-spot.ts"].map((file) => Bun.file(new URL(`../src/providers/${file}`, import.meta.url)).text()));
  const source = sources.join("\n");
  const called = [
    ...[...source.matchAll(/(?:\bec2|\ball)\(\s*"([A-Z]\w+)"/g)].map((match) => `ec2:${match[1]}`),
    ...[...source.matchAll(/\.quotas(?:<.+?>)?\("(\w+)"/g)].map((match) => `servicequotas:${match[1]}`),
  ];
  expect(called.filter((action) => action.startsWith("servicequotas:"))).toHaveLength(3);
  expect(called.length).toBeGreaterThan(20);
  expect([...new Set(called)].filter((action) => !awsPermissions.includes(action))).toEqual([]);
});
