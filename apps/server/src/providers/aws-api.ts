import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import { AwsClient } from "aws4fetch";
import { sleep } from "../runtime.ts";

/**
 * The few AWS APIs VM Bridge calls, signed with the user's access key (SigV4, through aws4fetch): EC2's query API
 * for instances, images, disks and spot prices, EC2 Instance Connect to hand an instance VM Bridge's SSH key, the Price
 * List API for on-demand and disk prices, and Service Quotas for the account's limit on spot machines. EC2 answers in
 * XML, read by `parseXml`.
 */

export interface AwsKeys {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  /** For tests. Default: the global `fetch`. */
  fetch?: (request: Request) => Promise<Response>;
}

export interface XmlNode {
  name: string;
  text: string;
  children: XmlNode[];
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text: string) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name: string) => {
    if (name.startsWith("#x") || name.startsWith("#X")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)));
    return entities[name] ?? whole;
  });
}

/**
 * The element tree of an AWS XML answer. Enough for EC2's: elements and text, no attributes, CDATA or mixed content.
 * Returns the root element.
 */
export function parseXml(xml: string): XmlNode {
  const top: XmlNode = { name: "", text: "", children: [] };
  const stack = [top];
  let last = 0;
  for (const match of xml.matchAll(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<(\/?)([\w:.-]+)[^>]*?(\/?)>/g)) {
    const current = stack.at(-1)!;
    current.text += decode(xml.slice(last, match.index));
    last = match.index + match[0].length;
    const [, closing, name, selfClosing] = match;
    if (!name) continue;
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node: XmlNode = { name, text: "", children: [] };
    current.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return top.children[0] ?? top;
}

export const child = (node: XmlNode | undefined, name: string) => node?.children.find((entry) => entry.name === name);
/** The trimmed text of `node`'s child `name`, or null when it is missing or empty. */
export const field = (node: XmlNode | undefined, name: string) => child(node, name)?.text.trim() || null;
/** The `item`s of an EC2 list such as `instancesSet`. */
export const items = (node: XmlNode | undefined, name: string) => child(node, name)?.children.filter((entry) => entry.name === "item") ?? [];

/** An error AWS answered, with its own code (such as `IncorrectInstanceState`) beside the SDK's. */
export class AwsError extends SandboxError {
  constructor(
    message: string,
    code: ErrorCode,
    readonly awsCode: string,
    sandboxId?: string,
  ) {
    super(message, { code, provider: "aws", sandboxId });
  }
}

const authCodes = new Set([
  "AuthFailure",
  "InvalidClientTokenId",
  "SignatureDoesNotMatch",
  "UnrecognizedClientException",
  "IncompleteSignature",
  "MissingAuthenticationToken",
  "UnauthorizedOperation",
  "AccessDenied",
  "AccessDeniedException",
  "OptInRequired",
]);
/** No room at AWS, or a limit of the account. EC2 answers some of these with a 500, and asking again at once does not help. */
const quotaCodes = new Set(["InsufficientInstanceCapacity", "UnfulfillableCapacity", "InstanceLimitExceeded", "MaxSpotInstanceCountExceeded", "VcpuLimitExceeded", "VolumeLimitExceeded"]);
const throttleCodes = new Set(["RequestLimitExceeded", "Throttling", "ThrottlingException", "TooManyRequestsException"]);

function errorCode(awsCode: string, status: number): ErrorCode {
  if (authCodes.has(awsCode) || awsCode.startsWith("AuthFailure.") || status === 401 || status === 403) return "auth";
  if (awsCode.endsWith(".NotFound") || awsCode.endsWith(".Malformed")) return "not_found";
  if (awsCode === "IncorrectInstanceState" || awsCode === "IncorrectState") return "invalid_argument";
  if (quotaCodes.has(awsCode)) return "quota";
  if (status >= 500 || throttleCodes.has(awsCode)) return "unavailable";
  return "provider";
}

/** EC2's messages for a missing permission end in a long encoded blob that helps nobody reading the dashboard. */
const tidy = (message: string) => message.replace(/\s*Encoded authorization failure message:[\s\S]*$/, "").trim();

/** For a refused EC2 `action`: which permission the access key lacks. AWS names it in some of its messages. */
function denied(code: string, action: string, message: string) {
  if (code === "AuthFailure.ServiceLinkedRoleCreationNotPermitted") {
    return "The account has never used spot machines, and the access key may not set that up: add iam:CreateServiceLinkedRole to its IAM policy";
  }
  if (code !== "UnauthorizedOperation") return message;
  const named = /not authorized to perform: ([\w-]+:\w+)/.exec(message)?.[1];
  return `The access key lacks the ${named ?? `ec2:${action}`} permission. Add it to its IAM policy`;
}

/** A signed AWS client for one region. Every call throws an `AwsError` on an AWS error. */
export function awsApi(keys: AwsKeys) {
  const signer = new AwsClient({ accessKeyId: keys.accessKeyId, secretAccessKey: keys.secretAccessKey, retries: 0 });
  const send = keys.fetch ?? ((request: Request) => fetch(request));

  /** Signs and sends, trying again on throttling and AWS's own failures. `read` turns an error answer into code and message. */
  async function call(url: string, init: RequestInit, service: string, region: string, read: (status: number, body: string) => { code: string; message: string }, sandboxId?: string) {
    for (let attempt = 0; ; attempt++) {
      const request = await signer.sign(url, { ...init, signal: AbortSignal.timeout(30_000), aws: { service, region } });
      let response: Response;
      try {
        response = await send(request);
      } catch (error) {
        if (attempt < 3) {
          await sleep(1_000 * 2 ** attempt);
          continue;
        }
        throw new AwsError(`Could not reach AWS: ${error instanceof Error ? error.message : String(error)}`, "unavailable", "NetworkError", sandboxId);
      }
      const body = await response.text();
      if (response.ok) return body;
      const { code, message } = read(response.status, body);
      const mapped = errorCode(code, response.status);
      if (mapped === "unavailable" && attempt < 3) {
        await sleep(1_000 * 2 ** attempt);
        continue;
      }
      throw new AwsError(`AWS: ${tidy(message) || code}`, mapped, code, sandboxId);
    }
  }

  /** An EC2 query API action, such as `DescribeInstances`, with its parameters already flattened (`InstanceId.1`). */
  async function ec2(action: string, params: Record<string, string> = {}, sandboxId?: string) {
    const body = new URLSearchParams({ Action: action, Version: "2016-11-15", ...params });
    const text = await call(
      `https://ec2.${keys.region}.amazonaws.com/`,
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" }, body: body.toString() },
      "ec2",
      keys.region,
      (status, answer) => {
        const error = child(child(parseXml(answer), "Errors"), "Error");
        const code = field(error, "Code") ?? `HTTP ${status}`;
        return { code, message: denied(code, action, field(error, "Message") ?? "") };
      },
      sandboxId,
    );
    return parseXml(text);
  }

  /** An AWS JSON 1.1 API call, as every API here but EC2 takes them. */
  async function json<T>(service: string, host: string, region: string, target: string, input: unknown, sandboxId?: string): Promise<T> {
    const text = await call(
      `https://${host}/`,
      { method: "POST", headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": target }, body: JSON.stringify(input) },
      service,
      region,
      (status, answer) => {
        let parsed: { __type?: string; message?: string; Message?: string } = {};
        try {
          parsed = JSON.parse(answer);
        } catch {}
        return { code: parsed.__type?.split("#").at(-1) ?? `HTTP ${status}`, message: parsed.message ?? parsed.Message ?? "" };
      },
      sandboxId,
    );
    return JSON.parse(text) as T;
  }

  return {
    ec2,
    /** Lets `user` sign in to the instance with `publicKey` over SSH for the next 60 seconds. */
    sendSshKey: (instanceId: string, user: string, publicKey: string) =>
      json<{ Success: boolean }>(
        "ec2-instance-connect",
        `ec2-instance-connect.${keys.region}.amazonaws.com`,
        keys.region,
        "AWSEC2InstanceConnectService.SendSSHPublicKey",
        { InstanceId: instanceId, InstanceOSUser: user, SSHPublicKey: publicKey },
        instanceId,
      ),
    /** Products from the Price List API, which only answers in us-east-1, for any region. */
    products: (filters: Record<string, string>) =>
      json<{ PriceList: string[] }>("pricing", "api.pricing.us-east-1.amazonaws.com", "us-east-1", "AWSPriceListService.GetProducts", {
        ServiceCode: "AmazonEC2",
        FormatVersion: "aws_v1",
        MaxResults: 20,
        Filters: Object.entries(filters).map(([Field, Value]) => ({ Type: "TERM_MATCH", Field, Value })),
      }),
    /** A Service Quotas action, such as `GetServiceQuota`. */
    quotas: <T>(action: string, input: Record<string, unknown>) =>
      json<T>("servicequotas", `servicequotas.${keys.region}.amazonaws.com`, keys.region, `ServiceQuotasV20190624.${action}`, input),
  };
}

export type AwsApi = ReturnType<typeof awsApi>;

/** EC2 list parameters: `prefix.1`, `prefix.2`, ... */
export const numbered = (prefix: string, values: string[]) => Object.fromEntries(values.map((value, index) => [`${prefix}.${index + 1}`, value]));

/** EC2 filters as query parameters: `Filter.1.Name`, `Filter.1.Value.1`, ... */
export function filters(entries: Record<string, string[]>) {
  const params: Record<string, string> = {};
  Object.entries(entries).forEach(([name, values], index) => {
    params[`Filter.${index + 1}.Name`] = name;
    Object.assign(params, numbered(`Filter.${index + 1}.Value`, values));
  });
  return params;
}

/** The first on-demand USD price in a Price List answer: per hour for an instance, per GB-month for a disk. Null when none. */
export function onDemandPrice(priceList: string[]): number | null {
  for (const entry of priceList) {
    const product = JSON.parse(entry) as { terms?: { OnDemand?: Record<string, { priceDimensions?: Record<string, { pricePerUnit?: { USD?: string } }> }> } };
    for (const term of Object.values(product.terms?.OnDemand ?? {})) {
      for (const dimension of Object.values(term.priceDimensions ?? {})) {
        const price = Number(dimension.pricePerUnit?.USD);
        if (Number.isFinite(price) && price > 0) return price;
      }
    }
  }
  return null;
}
