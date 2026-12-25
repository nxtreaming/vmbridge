import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import type { Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import type { ProviderLimit } from "@vmbridge/contracts";
import { sleep } from "../runtime.ts";
import { checkoutRoot, quote } from "../vm/runtime.ts";
import { AwsError, awsApi, child, field, filters, items, numbered, onDemandPrice, type AwsKeys, type XmlNode } from "./aws-api.ts";
import { awsSetup, launchedKey, spotQuota } from "./aws-setup.ts";
import { spotMarket, type SpotMarket, type SpotOffer } from "./aws-spot.ts";
import { sdkDriver } from "./sdk.ts";
import { forgetHost, sshDir, sshFailed, sshKey, sshProblem, sshReason, sshSandbox, sshTransport, type SshTarget, type Transport } from "./ssh.ts";
import { noCapacity, required, shape, type CpuArch, type MachineInfo, type MachineTrouble, type ProviderDefinition } from "./types.ts";

/**
 * AWS EC2 spot instances VM Bridge launches itself, all in one region and on Ubuntu Server. `spotMarket` ranks the
 * machines, and a launch takes the first AWS has room for. Each comes from a persistent spot request, the only kind
 * AWS can stop: sleep stops the instance (disk kept, memory gone) and wake starts it, so T3 starts again on every wake,
 * as on Vast.ai. When AWS takes one back it stops it, and starts it again itself once it has room. Checkpoints are
 * machine images (AMIs), named "region/ami-...".
 *
 * Earlier versions used instances the user picked instead. Their VMs keep working: VM Bridge starts and stops them, and
 * deleting such a VM only gives the instance back. Only instances with `launchedKey` are ever terminated or changed.
 *
 * Commands, files and ports go over SSH (see ssh.ts) to the instance's public address. T3, OpenCode and dev servers'
 * previews go through SSH tunnels, so only port 22 has to be open, and VM Bridge opens it itself to the computer it
 * runs on and nothing else, with a security group of its own (see `openSsh`). The user's own groups are never changed.
 */

/** The tag VM Bridge marks the instances it holds with: the SDK key and labels, as JSON. */
const tagKey = "vmbridge";
const keyLabel = "sandbox-sdk-key";
/** The user of Ubuntu's own images. */
const ubuntuUser = "ubuntu";
/** Canonical's AWS account, and its Ubuntu Server images (ubuntu.com/aws/docs). */
const ubuntuOwner = "099720109477";
const ubuntuImages: Record<CpuArch, string> = {
  x86_64: "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*",
  arm64: "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*",
};
const dayMs = 24 * 3_600_000;
const gib = 1024 ** 3;
/** A new VM's disk. It grows by itself once little is free (see `tend`), up to `maxDiskGb`. */
const diskGb = 20;
const maxDiskGb = 200;
const lowDiskGb = 5;
/** The fastest AWS fills a disk from an image ahead of use, in MiB/s. Without it, files are slow on their first read. */
const fillRate = 300;
/** A spot request still open this long after it was made, with no instance, launches one nobody waits for. */
const strayMs = 15 * 60_000;
/**
 * How long an image stays after a disk was made from it. The disk fills from it for minutes, and AWS does not say that
 * deleting it meanwhile is safe. A restored VM's image can hold the only copy of its work.
 */
const imageHoldMs = 60 * 60_000;
/** How long an instance runs with no SSH connection before it stops itself, if VM Bridge goes away (see `idleScript`). */
const idleStopMinutes = 60;
/**
 * VM Bridge's own security group, one in each VPC it uses. Its only inbound rule lets the computer VM Bridge runs on
 * reach port 22, at that computer's address now, so a new address replaces the old one.
 */
const sshGroupName = "vmbridge-ssh";
/** AWS bills every public IPv4 address $0.005 an hour, attached or not (aws.amazon.com/vpc/pricing). */
const publicIpv4Hourly = 0.005;
const hoursPerMonth = 730;

/** The regions offered in the settings, first the default. */
export const awsRegions = [
  "us-east-1", "us-east-2", "us-west-1", "us-west-2", "ca-central-1", "sa-east-1",
  "eu-west-1", "eu-west-2", "eu-west-3", "eu-central-1", "eu-central-2", "eu-north-1", "eu-south-1", "eu-south-2",
  "ap-south-1", "ap-south-2", "ap-southeast-1", "ap-southeast-2", "ap-southeast-3", "ap-southeast-4",
  "ap-northeast-1", "ap-northeast-2", "ap-northeast-3", "ap-east-1", "me-south-1", "me-central-1", "il-central-1", "af-south-1",
];

/** The operating systems the Price List API names, by an instance's `platformDetails`. Windows is not offered. */
const priceListOs: Record<string, string> = {
  "Linux/UNIX": "Linux",
  "Red Hat Enterprise Linux": "RHEL",
  "SUSE Linux": "SUSE",
  "Ubuntu Pro": "Ubuntu Pro",
};

export interface Instance {
  id: string;
  name: string | null;
  type: string;
  arch: CpuArch;
  state: string;
  zone: string;
  publicIp: string | null;
  ipv6: string | null;
  privateIp: string | null;
  /** Its SDK key and labels when VM Bridge holds it (see `tagKey`). */
  claim: Record<string, string> | null;
  /** The label of the VM Bridge that launched it (see `launchedKey`). Null: the user's own. */
  launched: string | null;
  spot: boolean;
  /** The spot request it was launched from, for spot instances. */
  spotRequest: string | null;
  /** As EC2 names it, such as "Linux/UNIX". */
  platform: string;
  /** Why AWS last stopped or terminated it, such as "Server.InsufficientInstanceCapacity". */
  stateReason: { code: string; message: string } | null;
  /** When it last started. */
  launchedAt: number;
  vpcId: string | null;
  /** Its primary network interface, whose security groups decide who reaches it. */
  nic: { id: string; groups: { id: string; name: string }[] } | null;
}

/** The SDK key and labels in VM Bridge's tag, or null for one it did not write. */
export function parseClaim(value: string | undefined) {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return null;
  }
}

const readArch = (node: XmlNode): CpuArch => (field(node, "architecture") === "arm64" ? "arm64" : "x86_64");

export function readInstance(node: XmlNode): Instance {
  const tags = Object.fromEntries(items(node, "tagSet").map((tag) => [field(tag, "key") ?? "", field(tag, "value") ?? ""]));
  const nics = items(node, "networkInterfaceSet");
  const ipv6 = nics.flatMap((nic) => items(nic, "ipv6AddressesSet").map((address) => field(address, "ipv6Address")))[0] ?? null;
  const reason = child(node, "stateReason");
  const primary = nics.find((nic) => field(child(nic, "attachment"), "deviceIndex") === "0");
  return {
    id: field(node, "instanceId") ?? "",
    name: tags.Name || null,
    type: field(node, "instanceType") ?? "",
    arch: readArch(node),
    state: field(node.children.find((entry) => entry.name === "instanceState"), "name") ?? "",
    zone: field(node.children.find((entry) => entry.name === "placement"), "availabilityZone") ?? "",
    publicIp: field(node, "ipAddress"),
    ipv6,
    privateIp: field(node, "privateIpAddress"),
    claim: parseClaim(tags[tagKey]),
    launched: tags[launchedKey] ?? null,
    spot: field(node, "instanceLifecycle") === "spot",
    spotRequest: field(node, "spotInstanceRequestId"),
    stateReason: reason ? { code: field(reason, "code") ?? "", message: field(reason, "message") ?? "" } : null,
    platform: field(node, "platformDetails") ?? (field(node, "platform") === "windows" ? "Windows" : "Linux/UNIX"),
    launchedAt: Date.parse(field(node, "launchTime") ?? "") || 0,
    vpcId: field(node, "vpcId"),
    nic: primary
      ? {
          id: field(primary, "networkInterfaceId") ?? "",
          groups: items(primary, "groupSet").map((group) => ({ id: field(group, "groupId") ?? "", name: field(group, "groupName") ?? "" })),
        }
      : null,
  };
}

/** States an instance can be started from or used in. Terminated ones are gone for good. */
const usableStates = ["pending", "running", "stopping", "stopped"];
type Kept<T> = Map<string, { value: Promise<T>; until: number }>;

/** Keeps what `read` answers under `key` for `ttlMs`. A failure, such as a missing permission, is asked again next time. */
function kept<T>(store: Kept<T>, key: string, ttlMs: number, read: () => Promise<T>) {
  const now = Date.now();
  const cached = store.get(key);
  if (cached && cached.until > now) return cached.value;
  const value = read();
  store.set(key, { value, until: now + ttlMs });
  value.catch(() => store.delete(key));
  return value;
}

/** Prices change rarely, so each is kept a while: on-demand and disk prices for a day, spot prices for an hour. */
const prices: Kept<number | null> = new Map();
const memories: Kept<number> = new Map();
/** Ubuntu's newest image, by region and CPU. */
const stockImages: Kept<Image> = new Map();
/** The default network's subnet in each zone, by account and region. */
const subnets: Kept<Map<string, Subnet>> = new Map();
/** Snapshots AWS kept when it deleted their image, by checkpoint, until they are deleted too. They are billed and nothing else finds them. */
const leftSnapshots = new Map<string, string[]>();

interface Image {
  id: string;
  arch: CpuArch;
  /** The device its root disk is on, such as "/dev/sda1". */
  root: string;
  sizeGb: number;
}

interface Subnet {
  id: string;
  vpcId: string;
}

/** Why AWS cannot launch one offer now, though it may launch the next. */
const fullCodes = new Set(["InsufficientInstanceCapacity", "UnfulfillableCapacity", "Unsupported", "SpotMaxPriceTooLow", "SpotInstanceTermination", "InsufficientFreeAddressesInSubnet"]);
/** The account's spot limit, counted in vCPUs, so a smaller machine may still fit. */
const quotaCodes = new Set(["MaxSpotInstanceCountExceeded", "VcpuLimitExceeded", "InstanceLimitExceeded"]);

/** Spot request states that mean AWS stops or terminates the instance in two minutes, or did, for its capacity or its price. */
const reclaimCodes = new Set([
  "marked-for-stop", "marked-for-termination", "instance-terminated-no-capacity", "instance-stopped-by-price", "instance-terminated-by-price",
]);
/** What AWS allows an account that never asked for more, in vCPUs (AWS's EC2 spot instance limits page). */
const defaultSpotLimit = 5;

/** The max price per hour field, or undefined for none. Throws a readable error for one AWS does not take, which is $0.001 or less too. */
export function maxHourlyPrice(value: string | undefined) {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const price = Number(trimmed.replace(/^\$/, ""));
  if (!Number.isFinite(price) || price <= 0.001) throw fail(`The AWS max price per hour must be a number of dollars above 0.001, such as 0.10, not "${value}".`, "invalid_argument");
  return price;
}

export interface AwsOptions extends AwsKeys {
  /** The user VM Bridge signs in to the user's own instances as. */
  user: string;
  /** The max price per hour field, in dollars. Empty: no limit. */
  maxHourly?: string;
  /** See `ProviderConfig.trouble`. */
  trouble?: () => MachineTrouble[];
  /** For tests. Default: `spotMarket`. */
  market?: SpotMarket;
  /** For tests, given where to sign in, as SSH is. Default: SSH (ssh.ts). */
  transport?: (target: (id: string) => Promise<SshTarget>) => Transport;
  /** For tests. Default: VM Bridge's own key. */
  publicKey?: () => Promise<string>;
  /** For tests. Default: this computer's public IPv4 address, from AWS's checkip service. */
  ownAddress?: () => Promise<string>;
  /** For tests: how often to read an instance's state while waiting, and how long to wait. */
  timing?: Partial<typeof defaultTiming>;
}

const defaultTiming = {
  pollMs: 1_000,
  /** From a start until EC2 reports the instance running. */
  startMs: 5 * 60_000,
  /** Between tries to start a spot instance whose stop AWS has not finished with. */
  settlePollMs: 3_000,
  /** From running until SSH lets VM Bridge in. */
  sshMs: 3 * 60_000,
  stopMs: 5 * 60_000,
  /** Until an image is saved, which takes longer the more its disk holds. */
  imageMs: 30 * 60_000,
  imagePollMs: 3_000,
  /** From a change of a disk's size until the machine can use it. */
  growMs: 5 * 60_000,
};

export type AwsProvider = Provider<Record<string, never>, "pause" | "size" | "snapshot" | "snapshot-delete"> & {
  /** Throws a readable error when the key is refused, or this computer cannot run SSH. */
  verify(): Promise<void>;
  reverse?: Transport["reverse"];
  machine(id: string): Promise<MachineInfo>;
  /** The instances among `ids` AWS marked to stop or terminate in two minutes, to take their spot capacity back. */
  reclaiming(ids: string[]): Promise<Set<string>>;
  /** See `Driver.archive`. */
  archive(id: string, saved: (checkpoint: string) => void): Promise<string | null>;
  /** See `Driver.checkpoints`. */
  checkpoints(labels: Record<string, string>): Promise<{ id: string; sandboxId: string; createdAt: number }[]>;
  /** Grows the disk of an instance VM Bridge launched when little of it is free. Looks at most once a minute. */
  tend(id: string): Promise<void>;
  /** See `Driver.cheaperArch`. */
  cheaperArch(size: { cpu: number; memoryMb: number }): Promise<CpuArch>;
  /** See `Driver.atRisk`. Asks the instance at most once a minute. */
  atRisk(id: string): Promise<boolean>;
  /** See `Driver.limit`. */
  limit(): Promise<ProviderLimit | null>;
  /** See `Driver.raiseLimit`. */
  raiseLimit(vcpus: number): Promise<void>;
};

const fail = (message: string, code: ErrorCode, sandboxId?: string) => new SandboxError(message, { code, provider: "aws", sandboxId });

/** EC2's tags for what a call makes, for each kind of resource in `kinds`. */
function tagged(kinds: string[], tags: Record<string, string>) {
  const params: Record<string, string> = {};
  kinds.forEach((kind, index) => {
    params[`TagSpecification.${index + 1}.ResourceType`] = kind;
    Object.entries(tags).forEach(([key, value], tag) => {
      params[`TagSpecification.${index + 1}.Tag.${tag + 1}.Key`] = key;
      params[`TagSpecification.${index + 1}.Tag.${tag + 1}.Value`] = value;
    });
  });
  return params;
}

/**
 * Stops the instance if VM Bridge goes away, as other providers' idle timers do: VM Bridge keeps an SSH connection
 * open to every VM it has awake, so an hour with none on port 22 means it is down. Only used where shutting down
 * stops the instance rather than terminating it.
 */
export const idleScript = `#!/bin/bash
idle=0
while sleep 60; do
  if awk '$4 == "01" && $2 ~ /:0016$/ { found = 1 } END { exit !found }' /proc/net/tcp /proc/net/tcp6 2>/dev/null; then idle=0; else idle=$((idle + 1)); fi
  if [ "$idle" -ge ${idleStopMinutes} ]; then sudo -n shutdown -h now 2>/dev/null || shutdown -h now; exit 0; fi
done
`;

/**
 * What a launched instance does on its first boot: lets VM Bridge's key in before SSH is up, and turns off Ubuntu's
 * background updates, which hold apt's lock and slow the first minutes. `idleScript` is a service, as AWS also starts an
 * instance it took back while VM Bridge is off. cloud-config is YAML, which JSON is a part of.
 */
export const userData = (publicKey: string) =>
  `#cloud-config\n${JSON.stringify({
    ssh_authorized_keys: [publicKey],
    bootcmd: [["systemctl", "mask", "--now", "--no-block", "apt-daily.timer", "apt-daily.service", "apt-daily-upgrade.timer", "apt-daily-upgrade.service", "unattended-upgrades.service"]],
    write_files: [
      { path: "/usr/local/bin/vmbridge-idle", permissions: "0755", content: idleScript },
      {
        path: "/etc/systemd/system/vmbridge-idle.service",
        content: "[Service]\nExecStart=/usr/local/bin/vmbridge-idle\nRestart=on-failure\n\n[Install]\nWantedBy=multi-user.target\n",
      },
    ],
    runcmd: [["systemctl", "enable", "--now", "vmbridge-idle.service"]],
  })}\n`;

/** Gives the root partition and its file system the disk's new space. growpart fails when there is none left to give. */
const growRoot = `set -e
part=$(readlink -f "/sys/dev/block/$(findmnt -no MAJ:MIN /)")
disk=\${part%/*}
sudo -n growpart "/dev/\${disk##*/}" "$(cat "$part/partition")" >/dev/null || true
sudo -n resize2fs "/dev/\${part##*/}" >/dev/null 2>&1`;

/**
 * Run as the SSH user on every start, before VM Bridge uses the instance. It keeps VM Bridge's key so later SSH
 * connections need no Instance Connect, makes the folders VM Bridge works in, and installs the tools its setup needs
 * if the image lacks any. `launched`: not on the user's own instances, which get `idleScript` here (see `userData`).
 */
export function bootScript(publicKey: string, { idleStop, launched }: { idleStop: boolean; launched: boolean }) {
  return `set -e
key=${quote(publicKey)}
mkdir -p ~/.ssh && chmod 700 ~/.ssh
touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
grep -qxF "$key" ~/.ssh/authorized_keys || printf '%s\\n' "$key" >> ~/.ssh/authorized_keys
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@" 2>/dev/null; fi; }
# set -e lets a failure inside && pass, so each step that needs root says what to do itself.
needs_root() { echo "VM Bridge needs $1 on the instance, and $(id -un) has no passwordless sudo. Run this there once: $2" >&2; exit 1; }
if [ ! -d ${checkoutRoot} ] || [ ! -w ${checkoutRoot} ]; then
  { as_root mkdir -p ${checkoutRoot} && as_root chown "$(id -u):$(id -g)" ${checkoutRoot}; } || needs_root "a ${checkoutRoot} folder it can write to" "sudo mkdir -p ${checkoutRoot} && sudo chown $(id -un): ${checkoutRoot}"
fi
mkdir -p /tmp/.sandbox-sdk
${launched ? "(setsid sudo -n snap refresh --hold >/dev/null 2>&1 < /dev/null &)\n" : ""}missing=""
for tool in curl git pkill setsid timeout; do command -v "$tool" >/dev/null 2>&1 || missing=1; done
if [ -n "$missing" ]; then
  if command -v apt-get >/dev/null; then
    { as_root env DEBIAN_FRONTEND=noninteractive apt-get update -qq && as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl git procps util-linux coreutils >/dev/null; } ||
      needs_root "curl, git, pkill, setsid and timeout" "sudo apt-get install -y curl git procps util-linux coreutils"
  elif command -v dnf >/dev/null; then
    as_root dnf install -y -q git procps-ng util-linux coreutils >/dev/null || needs_root "git, pkill, setsid and timeout" "sudo dnf install -y git procps-ng util-linux coreutils"
  fi
fi
${clearGitLocks}
${
    idleStop && !launched
      ? `cat > ~/.vmbridge-idle.sh <<'EOF'
${idleScript}EOF
pgrep -f '[v]mbridge-idle.sh' >/dev/null || setsid nohup bash ~/.vmbridge-idle.sh >/dev/null 2>&1 < /dev/null &`
      : "true"
  }`;
}

/**
 * Removes the lock files a git command left in a checkout when the instance stopped under it, as when AWS takes a spot
 * instance back mid-turn: they would make every later git command there fail. Only while no git runs, and only locks
 * over a minute old, so none in use goes.
 */
export const clearGitLocks = `if command -v pgrep >/dev/null && ! pgrep -x git >/dev/null; then
  for git in ${checkoutRoot}/*/.git; do
    [ -d "$git" ] || continue
    find "$git" -maxdepth 6 -name '*.lock' -type f -mmin +1 -not -path '*/objects/*' -delete 2>/dev/null || true
  done
fi`;

/**
 * Prints 200 when AWS says it is likelier than usual to take the instance back soon ("rebalance recommendation"), which
 * can come well before the two minutes' notice, and 404 when it does not. Only the instance itself can ask.
 */
const rebalanceCheck = `metadata=http://169.254.169.254/latest
token=$(curl -sf -m 5 -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' "$metadata/api/token")
curl -s -m 5 -o /dev/null -w '%{http_code}' -H "X-aws-ec2-metadata-token: $token" "$metadata/meta-data/events/recommendations/rebalance"`;

/** This computer's public IPv4 address, as AWS sees it. */
async function checkip() {
  const response = await fetch("https://checkip.amazonaws.com", { signal: AbortSignal.timeout(10_000) });
  const address = (await response.text()).trim();
  if (!response.ok || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) throw new Error("could not tell this computer's public address");
  return address;
}

export function aws(options: AwsOptions): AwsProvider {
  const api = awsApi(options);
  const { region } = options;
  const market = options.market ?? spotMarket({ api, region, account: options.accessKeyId, trouble: options.trouble, fetch: options.fetch });
  const timing = { ...defaultTiming, ...options.timing };
  const dir = sshDir("aws");
  const publicKey = options.publicKey ?? (async () => (await sshKey(dir)).publicKey);

  async function describe(params: Record<string, string>, sandboxId?: string) {
    const found: Instance[] = [];
    let token: string | null = null;
    do {
      const answer = await api.ec2("DescribeInstances", { ...params, ...(token ? { NextToken: token } : {}) }, sandboxId);
      for (const reservation of items(answer, "reservationSet")) for (const node of items(reservation, "instancesSet")) found.push(readInstance(node));
      token = field(answer, "nextToken");
    } while (token);
    return found;
  }

  async function instance(id: string) {
    const [found] = await describe(filters({ "instance-id": [id] }), id);
    // Terminated outside VM Bridge: its persistent spot request would launch another.
    if (found && found.launched !== null && found.spotRequest && !usableStates.includes(found.state)) await cancelRequests([found.spotRequest]).catch(() => {});
    if (!found || !usableStates.includes(found.state)) throw fail("The AWS instance was terminated", "not_found", id);
    return found;
  }

  const userOf = (instance: Instance) => (instance.launched === null ? options.user : ubuntuUser);

  function info(instance: Instance): SandboxInfo {
    const { [keyLabel]: key, ...labels } = instance.claim ?? {};
    return { id: instance.id, key, labels, state: instance.state === "running" ? "running" : "paused", createdAt: instance.launchedAt };
  }

  /** Why the last Instance Connect key hand-over failed, by instance, for the SSH error. */
  const keyProblems = new Map<string, string>();
  /** Why opening port 22 to this computer last failed, by instance, for the SSH error. */
  const accessProblems = new Map<string, string>();
  /** The address port 22 is open to on each instance, so every SSH retry does not ask AWS again. */
  const opened = new Map<string, string>();

  /** This computer's address, read again after a minute, as a laptop moves between networks. */
  let address: { value: Promise<string>; until: number } | null = null;
  function ownAddress() {
    if (!address || address.until < Date.now()) {
      const value = (options.ownAddress ?? checkip)();
      address = { value, until: Date.now() + 60_000 };
      value.catch(() => (address = null));
    }
    return address.value;
  }

  /** VM Bridge's security group in the VPC, made the first time. */
  async function sshGroup(vpcId: string) {
    const find = async () => items(await api.ec2("DescribeSecurityGroups", filters({ "group-name": [sshGroupName], "vpc-id": [vpcId] })), "securityGroupInfo")[0];
    const found = await find();
    if (found) return found;
    await api
      .ec2("CreateSecurityGroup", { GroupName: sshGroupName, GroupDescription: "Lets VM Bridge reach port 22 from the computer it runs on", VpcId: vpcId })
      .catch((error: unknown) => {
        // Made meanwhile, for another instance in the same VPC.
        if (!(error instanceof AwsError && error.awsCode === "InvalidGroup.Duplicate")) throw error;
      });
    const made = await find();
    if (!made) throw new Error(`the ${sshGroupName} security group was made but not found`);
    return made;
  }

  /** Leaves the group one inbound rule, port 22 from `cidr`: older addresses of this computer, and anything else, go. */
  async function allowOnly(group: XmlNode, cidr: string) {
    const GroupId = field(group, "groupId") ?? "";
    let present = false;
    for (const permission of items(group, "ipPermissions")) {
      const protocol = field(permission, "ipProtocol") ?? "";
      const from = field(permission, "fromPort");
      const to = field(permission, "toPort");
      const rule = {
        GroupId,
        "IpPermissions.1.IpProtocol": protocol,
        ...(from !== null ? { "IpPermissions.1.FromPort": from } : {}),
        ...(to !== null ? { "IpPermissions.1.ToPort": to } : {}),
      };
      for (const range of items(permission, "ipRanges")) {
        const value = field(range, "cidrIp") ?? "";
        if (protocol === "tcp" && from === "22" && to === "22" && value === cidr) present = true;
        else await api.ec2("RevokeSecurityGroupIngress", { ...rule, "IpPermissions.1.IpRanges.1.CidrIp": value });
      }
      for (const range of items(permission, "ipv6Ranges")) {
        await api.ec2("RevokeSecurityGroupIngress", { ...rule, "IpPermissions.1.Ipv6Ranges.1.CidrIpv6": field(range, "cidrIpv6") ?? "" });
      }
    }
    if (present) return;
    await api
      .ec2("AuthorizeSecurityGroupIngress", {
        GroupId,
        "IpPermissions.1.IpProtocol": "tcp",
        "IpPermissions.1.FromPort": "22",
        "IpPermissions.1.ToPort": "22",
        "IpPermissions.1.IpRanges.1.CidrIp": cidr,
        "IpPermissions.1.IpRanges.1.Description": "VM Bridge",
      })
      .catch((error: unknown) => {
        if (!(error instanceof AwsError && error.awsCode === "InvalidPermission.Duplicate")) throw error;
      });
  }

  /**
   * Opens port 22 on the instance to this computer only: VM Bridge's security group allows this computer's address
   * now and nothing else, and is added to the instance's own groups, which stay as they are.
   */
  async function openSsh(current: Instance) {
    const here = await ownAddress();
    if (opened.get(current.id) === here || !current.vpcId || !current.nic) return;
    const group = await sshGroup(current.vpcId);
    await allowOnly(group, `${here}/32`);
    const groupId = field(group, "groupId") ?? "";
    const groups = current.nic.groups.map((entry) => entry.id);
    if (!groups.includes(groupId)) {
      await api.ec2("ModifyNetworkInterfaceAttribute", { NetworkInterfaceId: current.nic.id, ...numbered("SecurityGroupId", [...groups, groupId]) }, current.id);
    }
    opened.set(current.id, here);
  }

  /**
   * Opens port 22 again for a reconnect, reading this computer's address afresh: a laptop that moved to another network
   * drops its SSH connections, and the old address would keep the new ones out.
   */
  async function reopenSsh(current: Instance) {
    if (!current.publicIp) return;
    address = null;
    try {
      await openSsh(current);
      accessProblems.delete(current.id);
    } catch (error) {
      accessProblems.set(current.id, error instanceof Error ? error.message : String(error));
    }
  }

  /** Takes VM Bridge's security group off an instance given back, unless it is the only one, which AWS requires. */
  async function closeSsh(current: Instance) {
    opened.delete(current.id);
    const groups = current.nic?.groups ?? [];
    const kept = groups.filter((entry) => entry.name !== sshGroupName);
    if (!current.nic || kept.length === groups.length || !kept.length) return;
    await api.ec2("ModifyNetworkInterfaceAttribute", { NetworkInterfaceId: current.nic.id, ...numbered("SecurityGroupId", kept.map((entry) => entry.id)) }, current.id);
  }

  /** Launched instances whose own key SSH refused, as when VM Bridge's key is new. They are handed it as the user's are. */
  const refusedKey = new Set<string>();
  const targets = new Map<string, Promise<SshTarget>>();
  /** Read once per start: a stopped instance gets a new public address when it starts. */
  function target(id: string) {
    let known = targets.get(id);
    if (!known) {
      known = (async () => {
        const current = await instance(id);
        const host = current.publicIp ?? current.ipv6 ?? current.privateIp;
        if (current.state !== "running" || !host) throw fail("The AWS instance has no address yet", "unavailable", id);
        if (host === current.publicIp) {
          try {
            await openSsh(current);
            accessProblems.delete(id);
          } catch (error) {
            accessProblems.set(id, error instanceof Error ? error.message : String(error));
          }
        }
        // The key works for 60 seconds, enough to sign in. The boot script then keeps it, so later connections need none.
        // Launched instances have it from their first boot.
        const user = userOf(current);
        if (current.launched === null || refusedKey.has(id)) {
          try {
            await api.sendSshKey(id, user, await publicKey());
            keyProblems.delete(id);
          } catch (error) {
            keyProblems.set(id, error instanceof Error ? error.message : String(error));
          }
        }
        return { host, port: 22, user };
      })();
      targets.set(id, known);
      known.catch(() => targets.delete(id));
    }
    return known;
  }

  const transport = options.transport?.(target) ?? sshTransport(target, () => sshKey(dir), dir);
  const sandbox = sshSandbox({ transport, fail, machine: "the AWS instance" });

  /** Waits until SSH lets VM Bridge in, reading the address and handing over the key again on every try. */
  async function untilSsh(current: Instance) {
    const { id } = current;
    const deadline = Date.now() + timing.sshMs;
    for (let attempt = 0; ; attempt++) {
      targets.delete(id);
      transport.close(id);
      // A machine still booting drops SSH's first packets, which then waits ever longer to send more. A new try is faster,
      // but later ones get longer, for a slow connection.
      const timeoutMs = Math.min(30_000, 5_000 + attempt * 3_000);
      const result = await transport.run(id, "true", { timeoutMs }).catch((error: unknown) => ({ exitCode: sshFailed, stdout: new Uint8Array(), stderr: error instanceof Error ? error.message : "" }));
      if (result.exitCode === 0) return;
      if (result.stderr.includes("Permission denied")) refusedKey.add(id);
      if (Date.now() > deadline) {
        const keyProblem = keyProblems.get(id);
        const accessProblem = accessProblems.get(id);
        const access = accessProblem
          ? `Opening port 22 to this computer failed: ${accessProblem}. `
          : "Check that no firewall on the instance or network ACL blocks port 22. ";
        throw fail(
          `VM Bridge could not sign in to the AWS instance over SSH as ${userOf(current)}${sshReason(result.stderr)}. ${access}` +
            `Check that the SSH user is right, and that it has EC2 Instance Connect (Ubuntu and Amazon Linux do)${keyProblem ? `, which failed: ${keyProblem}` : ""}. ` +
            `Or add this key to ~/.ssh/authorized_keys there: ${await publicKey()}`,
          "unavailable",
          id,
        );
      }
      await sleep(timing.pollMs);
    }
  }

  /** Whether shutting the instance down from inside stops it, so the idle safety net may. The user's own spot instances are left alone. */
  async function stopsOnShutdown(current: Instance) {
    if (current.launched !== null) return true;
    if (current.spot) return false;
    const answer = await api.ec2("DescribeInstanceAttribute", { InstanceId: current.id, Attribute: "instanceInitiatedShutdownBehavior" }, current.id).catch(() => null);
    return field(answer?.children.find((entry) => entry.name === "instanceInitiatedShutdownBehavior"), "value") === "stop";
  }

  /**
   * The start each instance last ran the boot script on, here, by its launch time, which EC2 moves on every start. One
   * already running when VM Bridge connects, such as after a failed setup, a restart of VM Bridge or a start from the
   * AWS console, is only connected to, not resumed, so `connect` boots it then. So is one that stopped and started again
   * without VM Bridge, as a spot instance AWS took back and started again does: its public address changed too.
   */
  const booted = new Map<string, number>();
  /** Waits for SSH and runs the boot script. */
  async function boot(current: Instance) {
    await untilSsh(current);
    await sandbox.raw(current.id, bootScript(await publicKey(), { idleStop: await stopsOnShutdown(current), launched: current.launched !== null }));
    booted.set(current.id, current.launchedAt);
  }

  /** Starts the instance if it is not running, and boots it. */
  async function start(id: string) {
    const deadline = Date.now() + timing.startMs;
    let current = await instance(id);
    while (current.state !== "running") {
      let settling = false;
      if (current.state === "stopped") {
        await api.ec2("StartInstances", numbered("InstanceId", [id]), id).catch((error: unknown) => {
          if (!(error instanceof AwsError)) throw error;
          // Started meanwhile, by someone else or a retry.
          if (error.awsCode === "IncorrectInstanceState") return;
          if (error.awsCode === "InsufficientInstanceCapacity") throw noCapacity("AWS has no capacity for this instance right now.", "aws", id);
          if (error.awsCode === "IncorrectSpotRequestState") {
            // Stopped by VM Bridge or from inside, not by AWS: its spot request takes a while to allow a start again.
            if (current.stateReason?.code.startsWith("Client.")) {
              settling = true;
              return;
            }
            // AWS stopped it to take its capacity back: only AWS can start it, once it has capacity again.
            const orPrice = options.maxHourly ? ", or because its price passed your max price," : "";
            throw noCapacity(`AWS stopped this spot instance to take its capacity back${orPrice} and starts it again once it can.`, "aws", id, true);
          }
          if (error.awsCode === "SpotMaxPriceTooLow") throw noCapacity("This AWS machine costs more than your max price right now.", "aws", id);
          throw error;
        });
      }
      if (Date.now() > deadline) throw fail(`The AWS instance did not start in time (it is ${current.state})`, "timeout", id);
      await sleep(settling ? timing.settlePollMs : timing.pollMs);
      current = await instance(id);
    }
    await boot(current);
  }

  /** Drops connections to an instance that stops, restarts or goes. */
  function disconnect(id: string) {
    booted.delete(id);
    risky.delete(id);
    transport.close(id);
    targets.delete(id);
  }

  async function stop(id: string) {
    disconnect(id);
    const current = await instance(id);
    if (current.state === "stopped") return;
    if (current.state !== "stopping") await api.ec2("StopInstances", numbered("InstanceId", [id]), id);
    const deadline = Date.now() + timing.stopMs;
    while (Date.now() < deadline && (await instance(id)).state !== "stopped") await sleep(timing.pollMs);
  }

  /** Gives the user's own instance back: stops it and removes VM Bridge's tag. It is never terminated. */
  async function release(id: string) {
    let current: Instance;
    try {
      current = await instance(id);
    } catch (error) {
      if (error instanceof SandboxError && error.code === "not_found") return;
      throw error;
    }
    if (current.state === "running" || current.state === "pending") {
      await api.ec2("StopInstances", numbered("InstanceId", [id]), id).catch((error: unknown) => {
        if (!(error instanceof AwsError && error.awsCode === "IncorrectInstanceState")) throw error;
      });
    }
    // Port 22 closes to this computer too. A failure leaves only this computer let in, so the release goes on.
    await closeSsh(current).catch(() => {});
    await api.ec2("DeleteTags", { ...numbered("ResourceId", [id]), "Tag.1.Key": tagKey }, id);
  }

  /** The instances VMs hold, those gone left out. */
  const held = () => describe(filters({ "tag-key": [tagKey], "instance-state-name": usableStates }));
  const withKey = async (key: string) => (await held()).filter((entry) => entry.claim?.[keyLabel] === key);

  /** The spot requests launches made that can still run an instance. */
  async function spotRequests(label?: string) {
    const params = filters({ ...(label === undefined ? { "tag-key": [launchedKey] } : { [`tag:${launchedKey}`]: [label] }) });
    const found: XmlNode[] = [];
    let token: string | null = null;
    do {
      const answer: XmlNode = await api.ec2("DescribeSpotInstanceRequests", { ...params, ...(token ? { NextToken: token } : {}) });
      found.push(...items(answer, "spotInstanceRequestSet"));
      token = field(answer, "nextToken");
    } while (token);
    return found
      .map((node) => ({
        id: field(node, "spotInstanceRequestId") ?? "",
        state: field(node, "state") ?? "",
        instanceId: field(node, "instanceId"),
        key: parseClaim(items(node, "tagSet").filter((tag) => field(tag, "key") === tagKey).map((tag) => field(tag, "value") ?? "")[0])?.[keyLabel],
        createdAt: Date.parse(field(node, "createTime") ?? "") || Date.now(),
      }))
      .filter((request) => ["open", "active", "disabled"].includes(request.state));
  }

  const cancelRequests = async (ids: string[]) => {
    if (ids.length) await api.ec2("CancelSpotInstanceRequests", numbered("SpotInstanceRequestId", ids));
  };

  /**
   * Terminates an instance VM Bridge launched, with its disk. Its spot request goes first: a persistent one that
   * outlives its instance launches another.
   */
  async function terminate(current: Instance) {
    const { id } = current;
    if (current.launched === null) throw fail("This AWS instance is your own, so VM Bridge does not delete it", "invalid_argument", id);
    disconnect(id);
    const request = current.spotRequest ?? (await spotRequests()).find((entry) => entry.instanceId === id)?.id;
    if (request) {
      await cancelRequests([request]).catch((error: unknown) => {
        if (!(error instanceof AwsError && error.awsCode === "InvalidSpotInstanceRequestID.NotFound")) throw error;
      });
    }
    const answer = await api.ec2("TerminateInstances", numbered("InstanceId", [id]), id).catch((error: unknown) => {
      if (error instanceof AwsError && error.awsCode === "InvalidInstanceID.NotFound") return null;
      throw error;
    });
    const state = answer && field(child(items(answer, "instancesSet")[0], "currentState"), "name");
    if (state && state !== "shutting-down" && state !== "terminated") throw fail(`AWS did not delete the instance (it is ${state})`, "provider", id);
  }

  async function destroy(id: string) {
    disconnect(id);
    const [current] = await describe(filters({ "instance-id": [id] }), id);
    if (current?.launched === null) await release(id);
    // One terminated outside VM Bridge may have left its spot request, so this goes on for it too.
    else if (current) await terminate(current);
    forgetHost(id, dir);
  }

  /** Cancels and terminates everything launched under `key`, except the instance `keep`. */
  async function discard(key: string, keep?: string) {
    // Requests first: an open one could still launch an instance after the look for them.
    const requests = (await spotRequests()).filter((request) => request.key === key && (!keep || request.instanceId !== keep));
    const instances = (await withKey(key)).filter((entry) => entry.launched !== null && entry.id !== keep);
    const kept = keep && (await instance(keep)).spotRequest;
    await cancelRequests(requests.map((request) => request.id).filter((id) => id !== kept));
    await Promise.all(instances.map(terminate));
  }

  let sweptAt = 0;
  /**
   * Cancels this VM Bridge's open spot requests that have no instance, before they launch one nobody uses: AWS keeps a
   * request it could not fill, and opens one again when its instance is terminated outside VM Bridge. A request whose
   * instance AWS stopped is open too, and cancelling it would delete the VM's disk, so any instance at all keeps it.
   */
  async function cancelStrays(label: string) {
    const open = (await spotRequests(label)).filter((request) => request.state === "open" && request.createdAt + strayMs < Date.now());
    if (!open.length) return;
    const live = await describe(filters({ "instance-state-name": usableStates }));
    await cancelRequests(open.filter((request) => !live.some((entry) => entry.spotRequest === request.id || entry.id === request.instanceId)).map((request) => request.id));
  }

  function readImage(node: XmlNode): Image {
    const root = field(node, "rootDeviceName") ?? "/dev/sda1";
    const disk = items(node, "blockDeviceMapping").find((entry) => field(entry, "deviceName") === root);
    return { id: field(node, "imageId") ?? "", arch: readArch(node), root, sizeGb: Number(field(child(disk, "ebs"), "volumeSize")) || 0 };
  }

  const stockImage = (arch: CpuArch) =>
    kept(stockImages, `${region} ${arch}`, dayMs, async () => {
      const answer = await api.ec2("DescribeImages", { "Owner.1": ubuntuOwner, ...filters({ name: [ubuntuImages[arch]], architecture: [arch], state: ["available"] }) });
      const [newest] = items(answer, "imagesSet").sort((a, b) => (field(b, "creationDate") ?? "").localeCompare(field(a, "creationDate") ?? ""));
      if (!newest) throw fail(`AWS has no Ubuntu Server image in ${region}`, "unavailable");
      return readImage(newest);
    });

  const checkpointOf = (id: string) => `${region}/${id}`;
  /** How the names of an instance's images start. */
  const imageName = (instanceId: string) => `vmbridge-${instanceId}-`;

  async function checkpointImage(checkpoint: string) {
    const [from, id = ""] = checkpoint.split("/");
    // Not "not found", which would give up a VM whose disk is still there.
    if (from !== region) throw fail(`This VM's disk is saved in ${from}. Pick that region for AWS in Accounts to use it.`, "invalid_argument");
    const [node] = items(await api.ec2("DescribeImages", filters({ "image-id": [id], state: ["available"] })), "imagesSet");
    if (!node) throw fail("The AWS machine image no longer exists", "not_found");
    return readImage(node);
  }

  const defaultSubnets = () =>
    kept(subnets, `${options.accessKeyId}:${region}`, dayMs, async () => {
      const answer = await api.ec2("DescribeSubnets", filters({ "default-for-az": ["true"], state: ["available"] }));
      const byZone = new Map(items(answer, "subnetSet").map((node) => [field(node, "availabilityZone") ?? "", { id: field(node, "subnetId") ?? "", vpcId: field(node, "vpcId") ?? "" }]));
      if (!byZone.size) {
        throw fail(`Your AWS account has no default network in ${region}. Make one at https://${region}.console.aws.amazon.com/vpc/home?region=${region}#CreateDefaultVpc: and try again.`, "invalid_argument");
      }
      return byZone;
    });

  /** Waits until a launched instance runs. One AWS gave up on at once fails with AWS's own code for it. */
  async function untilRunning(id: string) {
    const deadline = Date.now() + timing.startMs;
    for (;;) {
      // Right after a launch, AWS may not list it yet.
      const [current] = await describe(filters({ "instance-id": [id] }), id);
      if (current?.state === "running") return current;
      if (current && !usableStates.includes(current.state)) {
        const { code = "", message = "" } = current.stateReason ?? {};
        throw new AwsError(`AWS ended the instance as it started: ${message || code || "no reason given"}`, "unavailable", code.replace(/^(Server|Client)\./, ""), id);
      }
      if (Date.now() > deadline) throw fail(`The AWS instance did not start in time (it is ${current?.state ?? "not listed"})`, "timeout", id);
      await sleep(timing.pollMs);
    }
  }

  /** The CPU a new VM was asked to have (see sdk.ts). An image it starts from decides instead. */
  const askedArch = (labels: Record<string, string>): CpuArch => (labels.arch === "arm64" ? "arm64" : "x86_64");

  /**
   * Launches a spot instance on the best offer AWS has room for. When the account's spot limit is in the way it tries
   * half the size, down to 2 vCPUs, unless asked for this size alone. Never on demand, which costs far more.
   */
  async function launch(input: Parameters<AwsProvider["create"]>[0], key: string, found: Promise<Image>) {
    const maxHourly = maxHourlyPrice(options.maxHourly);
    const lookups = Promise.all([
      found,
      publicKey(),
      defaultSubnets().then(async (byZone) => {
        const group = await sshGroup([...byZone.values()][0]!.vpcId);
        // Opened while the instance starts. `target` does it again, and reports it when it fails.
        void ownAddress().then((here) => allowOnly(group, `${here}/32`)).catch(() => {});
        return { byZone, groupId: field(group, "groupId") ?? "" };
      }),
    ]);
    // VM Bridge always gives the size in numbers.
    let size = typeof input.size === "object" ? { cpu: input.size.cpu, memoryMb: input.size.memoryMb } : { cpu: 4, memoryMb: 16 * 1024 };
    // How it was asked for, which says nothing about the instance later.
    const { fullMemory, ...labels } = input.labels;
    // Types with much memory have it at half the CPUs, which costs less and takes less of the account's limit.
    if (fullMemory) size.cpu = Math.max(2, size.cpu / 2);
    const zones = lookups.then(([, , { byZone }]) => new Set(byZone.keys()));
    // `lookups` reports it, also when the offers are never asked for.
    zones.catch(() => {});
    const offered = async () => market.offers({ ...size, arch: input.from === undefined ? askedArch(input.labels) : (await found).arch, maxHourly, zones });
    let [[image, sshPublicKey, { byZone, groupId }], offers] = await Promise.all([lookups, offered()]);
    const tags = { [tagKey]: JSON.stringify({ ...labels, [keyLabel]: key }), [launchedKey]: labels.vmbridge ?? "" };
    let fill = input.from !== undefined;
    let failed = false;

    const run = async (offer: SpotOffer, subnet: Subnet) => {
      const answer = await api.ec2("RunInstances", {
        // A new one each time: a request sent again after its answer was lost launches nothing more.
        ClientToken: crypto.randomUUID(),
        ImageId: image.id,
        InstanceType: offer.type,
        MinCount: "1",
        MaxCount: "1",
        "InstanceMarketOptions.MarketType": "spot",
        "InstanceMarketOptions.SpotOptions.SpotInstanceType": "persistent",
        "InstanceMarketOptions.SpotOptions.InstanceInterruptionBehavior": "stop",
        ...(maxHourly === undefined ? {} : { "InstanceMarketOptions.SpotOptions.MaxPrice": String(maxHourly) }),
        InstanceInitiatedShutdownBehavior: "stop",
        "MetadataOptions.HttpTokens": "required",
        "NetworkInterface.1.DeviceIndex": "0",
        "NetworkInterface.1.SubnetId": subnet.id,
        "NetworkInterface.1.AssociatePublicIpAddress": "true",
        "NetworkInterface.1.DeleteOnTermination": "true",
        "NetworkInterface.1.SecurityGroupId.1": groupId,
        "BlockDeviceMapping.1.DeviceName": image.root,
        "BlockDeviceMapping.1.Ebs.VolumeType": "gp3",
        "BlockDeviceMapping.1.Ebs.VolumeSize": String(Math.max(diskGb, image.sizeGb)),
        "BlockDeviceMapping.1.Ebs.DeleteOnTermination": "true",
        "BlockDeviceMapping.1.Ebs.Encrypted": "true",
        ...(fill ? { "BlockDeviceMapping.1.Ebs.VolumeInitializationRate": String(fillRate) } : {}),
        UserData: Buffer.from(userData(sshPublicKey)).toString("base64"),
        ...tagged(["instance", "volume", "spot-instances-request"], tags),
      });
      const id = field(items(answer, "instancesSet")[0], "instanceId");
      if (!id) throw fail("AWS launched no instance", "provider");
      return untilRunning(id);
    };

    for (;;) {
      /** The account's limit has no room for a machine with this many vCPUs. */
      let tooMany = Number.POSITIVE_INFINITY;
      for (let index = 0; index < offers.length; index++) {
        const offer = offers[index]!;
        if (offer.vcpus >= tooMany) continue;
        const subnet = byZone.get(offer.zone);
        if (!subnet) continue;
        try {
          const launched = await run(offer, subnet);
          // An offer that failed can have left its request open, which would launch a second instance.
          // `cancelStrays` gets it later if this cannot.
          if (failed) await discard(key, launched.id).catch(() => {});
          return launched;
        } catch (error) {
          if (!(error instanceof AwsError)) throw error;
          failed = true;
          if (quotaCodes.has(error.awsCode)) tooMany = offer.vcpus;
          else if (fullCodes.has(error.awsCode)) market.full(offer);
          else {
            // AWS refuses to fill the disk ahead when too many are being filled. Then the same offer without it.
            if (!fill || error.code === "auth" || error.awsCode === "NetworkError") throw error;
            fill = false;
            index--;
          }
          if (error.sandboxId) await discard(key);
        }
      }
      if (tooMany === Number.POSITIVE_INFINITY) throw noCapacity(`AWS has no spot machine free for this VM in ${region} right now.`, "aws");
      if (fullMemory || size.cpu / 2 < 2) {
        throw fail(
          `Your AWS account's limit on spot machines in ${region} leaves no room for another VM. Delete a VM, or raise "All Standard Spot Instance Requests" at https://${region}.console.aws.amazon.com/servicequotas/home/services/ec2/quotas/${spotQuota.QuotaCode}`,
          "quota",
        );
      }
      size = { cpu: size.cpu / 2, memoryMb: size.memoryMb / 2 };
      offers = await offered();
    }
  }

  async function create(input: Parameters<AwsProvider["create"]>[0]): Promise<SandboxInfo> {
    if (Object.keys(input.env ?? {}).length > 0) throw fail("AWS sets no environment at create here", "unsupported");
    const { key } = input;
    if (!key) throw fail("An AWS VM needs a key to find it by", "invalid_argument");
    // Made by a create whose answer was lost.
    const [made] = await withKey(key);
    if (made) {
      await start(made.id);
      return info(await instance(made.id));
    }
    const image = input.from === undefined ? stockImage(askedArch(input.labels)) : checkpointImage(input.from);
    try {
      const launched = await launch(input, key, image);
      await boot(launched);
      return info(launched);
    } catch (error) {
      // Nothing it launched may stay and be billed. What this misses, `clearFailedCreates` in fleet.ts and
      // `cancelStrays` look for later.
      await discard(key).catch(() => {});
      // To the fleet, "not found" means the checkpoint is gone, and it then gives up the VM.
      const imageExists = await image.then(() => true, () => false);
      if (imageExists && error instanceof SandboxError && error.code === "not_found") throw fail(error.message, "unavailable");
      throw error;
    }
  }

  /** Saves the instance's disk as a machine image, restarting it first when it runs. Leaves none behind on a failure, except one still being made (see `checkpoints`). */
  async function saveImage(current: Instance) {
    const { id } = current;
    if (current.launched === null) throw fail("This AWS instance is your own, so VM Bridge saves no image of it", "unsupported", id);
    disconnect(id);
    const Name = `${imageName(id)}${Date.now()}`;
    const answer = await api.ec2("CreateImage", { InstanceId: id, Name, ...tagged(["image", "snapshot"], { [launchedKey]: current.launched }) }, id).catch(async (error: unknown) => {
      // Sent again after its answer was lost.
      if (!(error instanceof AwsError && error.awsCode === "InvalidAMIName.Duplicate")) throw error;
      return items(await api.ec2("DescribeImages", { "Owner.1": "self", ...filters({ name: [Name] }) }), "imagesSet")[0];
    });
    const imageId = field(answer, "imageId");
    if (!imageId) throw fail("AWS made no machine image", "provider", id);
    try {
      const deadline = Date.now() + timing.imageMs;
      for (;;) {
        const [node] = items(await api.ec2("DescribeImages", filters({ "image-id": [imageId] })), "imagesSet");
        const state = field(node, "imageState");
        if (state === "available") return checkpointOf(imageId);
        if (state && state !== "pending") throw fail(`AWS could not save the machine image (it is ${state})`, "provider", id);
        if (Date.now() > deadline) throw fail("AWS did not save the machine image in time", "timeout", id);
        await sleep(timing.imagePollMs);
      }
    } catch (error) {
      // An image still being made may not list its snapshot yet, which deleting it would then leave.
      if (!(error instanceof SandboxError && error.code === "timeout")) await deleteImage(checkpointOf(imageId)).catch(() => {});
      throw error;
    }
  }

  /**
   * Deletes a machine image and the snapshots of its disks, which AWS keeps and bills otherwise. Refuses while a disk
   * made from it is new (see `imageHoldMs`): the fleet then tries again later.
   */
  async function deleteImage(checkpoint: string) {
    const [from = "", id = ""] = checkpoint.split("/");
    // The region in the settings can have changed since.
    const there = from === region ? api : awsApi({ ...options, region: from });
    const [node] = items(await there.ec2("DescribeImages", { "Owner.1": "self", ...filters({ "image-id": [id] }) }), "imagesSet");
    if (!node) return deleteSnapshots(checkpoint, there);
    const snapshots = items(node, "blockDeviceMapping").flatMap((disk) => field(child(disk, "ebs"), "snapshotId") ?? []);
    if (snapshots.length) {
      const disks = items(await there.ec2("DescribeVolumes", filters({ "snapshot-id": snapshots })), "volumeSet");
      if (disks.some((disk) => Date.parse(field(disk, "createTime") ?? "") > Date.now() - imageHoldMs)) {
        throw fail("A new disk is still filling from this machine image", "unavailable");
      }
    }
    // In one call, as nothing would find the snapshots once their image is gone. Those AWS then keeps are noted.
    const answer = await there.ec2("DeregisterImage", { ImageId: id, DeleteAssociatedSnapshots: "true" });
    const kept = items(answer, "deleteSnapshotResultSet").flatMap((result) => (field(result, "returnCode") === "success" ? [] : (field(result, "snapshotId") ?? [])));
    if (kept.length) leftSnapshots.set(checkpoint, kept);
    await deleteSnapshots(checkpoint, there);
    return true;
  }

  /** Deletes the snapshots left of an image that is gone. Returns whether there were any. */
  async function deleteSnapshots(checkpoint: string, there: typeof api) {
    const left = leftSnapshots.get(checkpoint);
    if (!left) return false;
    for (const SnapshotId of left) {
      await there.ec2("DeleteSnapshot", { SnapshotId }).catch((error: unknown) => {
        if (!(error instanceof AwsError && error.awsCode === "InvalidSnapshot.NotFound")) throw error;
      });
    }
    leftSnapshots.delete(checkpoint);
    return true;
  }

  async function archive(id: string, saved: (checkpoint: string) => void) {
    const current = await instance(id);
    if (current.launched === null || current.state !== "stopped") return null;
    // Left by an archive VM Bridge stopped during. No VM can have it as its checkpoint: that one has no instance anymore.
    const left = await api.ec2("DescribeImages", { "Owner.1": "self", ...filters({ name: [`${imageName(id)}*`] }) });
    for (const image of items(left, "imagesSet")) await deleteImage(checkpointOf(field(image, "imageId") ?? ""));
    const checkpoint = await saveImage(current);
    // It may have started meanwhile, and its disk moved on from the image.
    const now = await instance(id).catch((error: unknown) => {
      // Terminated outside VM Bridge meanwhile, so the image is all that is left of its disk.
      if (error instanceof SandboxError && error.code === "not_found") return null;
      throw error;
    });
    if (now && (now.state !== "stopped" || now.launchedAt !== current.launchedAt)) {
      await deleteImage(checkpoint);
      return null;
    }
    saved(checkpoint);
    // The disk is safe, so the VM is archived either way. `reconcileSleeping` in fleet.ts deletes an instance left here.
    await destroy(id).catch(() => {});
    return checkpoint;
  }

  async function checkpoints(labels: Record<string, string>) {
    const answer = await api.ec2("DescribeImages", { "Owner.1": "self", ...filters({ [`tag:${launchedKey}`]: [labels.vmbridge ?? ""] }) });
    return items(answer, "imagesSet").flatMap((node) => {
      const [, sandboxId] = /^vmbridge-(i-\w+)-\d+$/.exec(field(node, "name") ?? "") ?? [];
      const createdAt = Date.parse(field(node, "creationDate") ?? "");
      return sandboxId && createdAt ? [{ id: checkpointOf(field(node, "imageId") ?? ""), sandboxId, createdAt }] : [];
    });
  }

  /** When to look at each instance's disk again. */
  const tendAt = new Map<string, number>();
  async function tend(id: string) {
    if ((tendAt.get(id) ?? 0) > Date.now()) return;
    tendAt.set(id, Date.now() + 60_000);
    const out = new TextDecoder().decode(await sandbox.raw(id, "df -B1 --output=avail,size / | tail -n 1"));
    const [free = Number.NaN, size = 0] = out.trim().split(/\s+/).map(Number);
    if (!(free < lowDiskGb * gib)) return;
    // AWS limits how often a disk can grow, so a failure is not tried again every minute.
    tendAt.set(id, Date.now() + 10 * 60_000);
    if ((await instance(id)).launched === null) return;
    const [volume] = items(await api.ec2("DescribeVolumes", filters({ "attachment.instance-id": [id] }), id), "volumeSet");
    const VolumeId = field(volume, "volumeId");
    const sizeGb = Number(field(volume, "size"));
    if (!VolumeId || !sizeGb) return;
    // Much smaller than its disk: the disk grew before and the file system did not.
    if (sizeGb * gib - size < 10 * gib) {
      const grown = Math.min(maxDiskGb, sizeGb + Math.max(20, Math.ceil(sizeGb / 2)));
      if (grown <= sizeGb) return;
      await api.ec2("ModifyVolume", { VolumeId, Size: String(grown) }, id);
      const deadline = Date.now() + timing.growMs;
      for (;;) {
        const answer = await api.ec2("DescribeVolumesModifications", { "VolumeId.1": VolumeId }, id);
        const state = field(items(answer, "volumeModificationSet")[0], "modificationState");
        // The new space is there from "optimizing" on.
        if (state === "optimizing" || state === "completed") break;
        if (state === "failed" || Date.now() > deadline) throw fail("AWS did not grow the disk", "provider", id);
        await sleep(timing.pollMs);
      }
    }
    await sandbox.raw(id, growRoot);
    tendAt.set(id, Date.now() + 60_000);
  }

  /** When to ask each instance about its risk again, and those at risk, by the start (see `booted`) they were on then. */
  const riskAt = new Map<string, number>();
  const risky = new Map<string, number | undefined>();
  /** Whether VM Bridge launched each instance, which never changes. */
  const ours = new Map<string, boolean>();
  async function atRisk(id: string) {
    const started = booted.get(id);
    if (risky.has(id) && risky.get(id) === started) return true;
    if ((riskAt.get(id) ?? 0) > Date.now()) return false;
    riskAt.set(id, Date.now() + 60_000);
    try {
      if (!ours.has(id)) ours.set(id, (await instance(id)).launched !== null);
      if (!ours.get(id) || new TextDecoder().decode(await sandbox.raw(id, rebalanceCheck)).trim() !== "200") return false;
    } catch {
      return false;
    }
    risky.set(id, started);
    return true;
  }

  async function cheaperArch(size: { cpu: number; memoryMb: number }): Promise<CpuArch> {
    const cost = async (arch: CpuArch) => (await market.offers({ ...size, arch, maxHourly: maxHourlyPrice(options.maxHourly) }))[0]?.cost;
    const [x86, arm] = await Promise.all([cost("x86_64").catch(() => undefined), cost("arm64").catch(() => undefined)]);
    if (arm === undefined) return "x86_64";
    // Under a max price, x86_64 can have nothing where ARM does.
    if (x86 === undefined) return options.maxHourly ? "arm64" : "x86_64";
    return arm < x86 ? "arm64" : "x86_64";
  }

  /** What `read` answers, or `missing` when AWS keeps nothing of the account's own for its spot limit. */
  const orMissing = <T>(read: Promise<T>, missing: T) =>
    read.catch((error: unknown) => {
      if (error instanceof AwsError && error.awsCode === "NoSuchResourceException") return missing;
      throw error;
    });

  async function limit(): Promise<ProviderLimit | null> {
    const asked = async (Status: string) =>
      (await orMissing(api.quotas<{ RequestedQuotas?: { DesiredValue: number }[] }>("ListRequestedServiceQuotaChangeHistoryByQuota", { ...spotQuota, Status }), {})).RequestedQuotas ?? [];
    try {
      const [{ Quota }, ...requests] = await Promise.all([
        orMissing(api.quotas<{ Quota: { Value: number } }>("GetServiceQuota", spotQuota), { Quota: { Value: defaultSpotLimit } }),
        asked("PENDING"),
        asked("CASE_OPENED"),
      ]);
      const desired = requests.flat().map((request) => request.DesiredValue);
      return { vcpus: Quota.Value, requested: desired.length ? Math.max(...desired) : null };
    } catch (error) {
      if (error instanceof AwsError && error.code === "auth") return null;
      throw error;
    }
  }

  async function raiseLimit(vcpus: number) {
    await api.quotas("RequestServiceQuotaIncrease", { ...spotQuota, DesiredValue: vcpus }).catch((error: unknown) => {
      if (!(error instanceof AwsError)) throw error;
      if (error.awsCode === "ResourceAlreadyExistsException") throw fail("AWS already has a request to raise this limit. Wait for its answer.", "invalid_argument");
      if (error.awsCode === "AccessDeniedException") throw fail("The access key may not ask AWS for a higher limit. Add servicequotas:RequestServiceQuotaIncrease and iam:CreateServiceLinkedRole to its IAM policy.", "auth");
      throw error;
    });
  }

  const memoryOf = (type: string) =>
    kept(memories, type, dayMs, async () => {
      const [found] = items(await api.ec2("DescribeInstanceTypes", { "InstanceType.1": type }), "instanceTypeSet");
      return Number(field(child(found, "memoryInfo"), "sizeInMiB")) / 1024;
    });

  const onDemandHourly = (instance: Instance) => {
    const os = priceListOs[instance.platform];
    if (!os) return Promise.resolve(null);
    return kept(prices, `ondemand:${region}:${instance.type}:${os}`, dayMs, async () =>
      onDemandPrice(
        (
          await api.products({
            regionCode: region,
            instanceType: instance.type,
            operatingSystem: os,
            tenancy: "Shared",
            preInstalledSw: "NA",
            capacitystatus: "Used",
            licenseModel: "No License required",
          })
        ).PriceList,
      ),
    );
  };

  /** The spot price now for the instance's type in its zone, which is what a spot instance pays while it runs. */
  const spotHourly = (instance: Instance) =>
    kept(prices, `spot:${instance.zone}:${instance.type}:${instance.platform}`, 3_600_000, async () => {
      const answer = await api.ec2("DescribeSpotPriceHistory", {
        "InstanceType.1": instance.type,
        "ProductDescription.1": instance.platform,
        AvailabilityZone: instance.zone,
        StartTime: new Date().toISOString(),
      });
      const price = Number(field(items(answer, "spotPriceHistorySet")[0], "spotPrice"));
      return Number.isFinite(price) && price > 0 ? price : null;
    });

  /** Per hour for the instance's disks, from their sizes and the region's price per GB-month of each volume type. */
  async function diskHourly(id: string) {
    const answer = await api.ec2("DescribeVolumes", filters({ "attachment.instance-id": [id] }), id);
    let total = 0;
    for (const volume of items(answer, "volumeSet")) {
      const type = field(volume, "volumeType") ?? "gp3";
      const gbMonth = await kept(prices, `disk:${region}:${type}`, dayMs, async () =>
        onDemandPrice((await api.products({ regionCode: region, productFamily: "Storage", volumeApiName: type })).PriceList),
      );
      if (gbMonth === null) return null;
      total += (Number(field(volume, "size")) * gbMonth) / hoursPerMonth;
    }
    return total;
  }

  return {
    name: "aws",
    reverse: transport.reverse,
    keyMode: "best-effort",
    capabilities: new Set(["pause", "size", "snapshot", "snapshot-delete"] as const),

    async verify() {
      const problem = sshProblem("AWS");
      if (problem) throw fail(problem, "unsupported");
      maxHourlyPrice(options.maxHourly);
      await api.ec2("DescribeInstances", { MaxResults: "5" });
    },

    async machine(id) {
      const current = await instance(id);
      const [memoryGb, spot, onDemand, disk] = await Promise.all([
        memoryOf(current.type).catch(() => null),
        current.spot ? spotHourly(current).catch(() => null) : null,
        onDemandHourly(current).catch(() => null),
        diskHourly(id).catch(() => null),
      ]);
      const running = (compute: number | null) => (compute === null ? null : compute + (disk ?? 0) + (current.publicIp ? publicIpv4Hourly : 0));
      return {
        // The user's own instance has a name they gave it.
        name: current.launched === null ? current.name : null,
        machine: `${current.type}, ${current.spot ? "spot" : "on-demand"}`,
        zone: current.zone,
        arch: current.arch,
        ...(memoryGb && { memoryGb }),
        runningHourly: running(current.spot ? spot : onDemand),
        onDemandHourly: current.spot ? running(onDemand) : null,
        asleepHourly: disk,
        spotCapacity: null,
      };
    },

    async reclaiming(ids) {
      if (!ids.length) return new Set<string>();
      const answer = await api.ec2("DescribeSpotInstanceRequests", filters({ "instance-id": ids }));
      return new Set(
        items(answer, "spotInstanceRequestSet")
          .filter((entry) => reclaimCodes.has(field(child(entry, "status"), "code") ?? ""))
          .map((entry) => field(entry, "instanceId") ?? ""),
      );
    },

    archive,
    checkpoints,
    tend,
    cheaperArch,
    atRisk,
    limit,
    raiseLimit,
    create,

    find: async (key) => {
      const [found] = await withKey(key);
      return found && info(found);
    },

    connect: async (id) => {
      const current = await instance(id);
      if (current.state === "running") {
        // `boot` reads the address again, and connections to the old one are closed.
        if (booted.get(id) !== current.launchedAt) await boot(current);
        else await reopenSsh(current);
      }
      return info(current);
    },

    list: async (labels) => {
      if (labels.vmbridge && sweptAt + strayMs < Date.now()) {
        sweptAt = Date.now();
        void cancelStrays(labels.vmbridge).catch(() => {});
      }
      return (await held())
        .filter((entry) => entry.claim && keyLabel in entry.claim && Object.entries(labels).every(([name, value]) => entry.claim?.[name] === value))
        .map(info);
    },

    destroy,
    exec: sandbox.exec,
    files: sandbox.files,
    previewUrl: sandbox.previewUrl,
    native: () => ({}),

    pause: stop,
    resume: start,
    snapshot: async (id) => ({ id: await saveImage(await instance(id)) }),
    deleteSnapshot: deleteImage,
  };
}

export const awsProvider: ProviderDefinition = {
  id: "aws",
  label: "AWS",
  website: "https://aws.amazon.com/ec2",
  page: (id, { region }) => `https://${region}.console.aws.amazon.com/ec2/home?region=${region}#InstanceDetails:instanceId=${id}`,
  autoSize: true,
  sharedBase: true,
  spot: true,
  fields: [
    { key: "accessKeyId", label: "Access key ID", kind: "secret", required: true, placeholder: "AKIA..." },
    { key: "secretAccessKey", label: "Secret access key", kind: "secret", required: true },
    {
      key: "region",
      label: "Region",
      kind: "select",
      required: true,
      options: awsRegions.map((value) => ({ value, label: value })),
      help: "All its VMs run in this region.",
    },
    {
      key: "maxHourly",
      label: "Max price per hour",
      kind: "text",
      required: false,
      placeholder: "0.10",
      help: "In dollars, for the machine without its disk and address. VM Bridge leaves a machine that comes to cost more. Empty: no limit.",
    },
  ],
  keySetup: awsSetup,
  features: {
    // A stopped instance keeps its disk. Memory and processes go, and T3 starts again on wake.
    sleep: "stop",
    keepsDisk: true,
    keepsMemory: false,
  },
  sizes: [shape(2, 8), shape(4, 16), shape(8, 32), shape(16, 64)],
  defaultSize: "4x16",

  open(config) {
    const provider = aws({
      accessKeyId: required(config, "accessKeyId", "AWS access key ID"),
      secretAccessKey: required(config, "secretAccessKey", "AWS secret access key"),
      region: config.values.region || awsRegions[0]!,
      // Saved with the instances an earlier version let the user pick.
      user: config.values.sshUser || ubuntuUser,
      maxHourly: config.values.maxHourly,
      trouble: config.trouble,
    });
    return {
      ...sdkDriver({ id: "aws", provider, sleep: "pause", sizeOnRestore: true }),
      reverse: provider.reverse,
      verify: provider.verify,
      machine: provider.machine,
      reclaiming: provider.reclaiming,
      archive: provider.archive,
      checkpoints: provider.checkpoints,
      cheaperArch: ({ vcpus, memoryGb }) => provider.cheaperArch({ cpu: vcpus, memoryMb: memoryGb * 1024 }),
      atRisk: (box) => provider.atRisk(box.id),
      limit: provider.limit,
      raiseLimit: provider.raiseLimit,
      // Growing a disk can take minutes, which nothing that keeps a VM awake should wait for.
      keepAlive: async (box) => void provider.tend(box.id).catch(() => {}),
      // Not through the SDK, which connects first: an instance that does not answer could then never be deleted.
      destroy: provider.destroy,
    };
  },
};
