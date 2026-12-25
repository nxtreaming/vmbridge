import type { KeySetup } from "@vmbridge/contracts";

/** What VM Bridge's AWS access key may do, and the command that makes a key with just that. */

/**
 * Marks what VM Bridge made itself (instances, disks, spot requests, images and their snapshots) with the label of the
 * VM Bridge that did. Without it, an instance is the user's own.
 */
export const launchedKey = "vmbridge-launched";
/** The account's limit on the spot machines VM Bridge launches, in vCPUs: "All Standard Spot Instance Requests". */
export const spotQuota = { ServiceCode: "ec2", QuotaCode: "L-34B43A08" };

/** The IAM actions the access key needs, for the docs. */
export const awsPermissions = [
  "ec2:DescribeInstances", "ec2:DescribeInstanceAttribute", "ec2:DescribeInstanceTypes", "ec2:DescribeImages", "ec2:DescribeSubnets",
  "ec2:DescribeAvailabilityZones", "ec2:DescribeSecurityGroups", "ec2:DescribeVolumes", "ec2:DescribeVolumesModifications",
  "ec2:DescribeSpotInstanceRequests", "ec2:DescribeSpotPriceHistory", "ec2:GetSpotPlacementScores",
  "ec2:RunInstances", "ec2:StartInstances", "ec2:StopInstances", "ec2:TerminateInstances", "ec2:CancelSpotInstanceRequests",
  "ec2:CreateTags", "ec2:DeleteTags", "ec2:CreateImage", "ec2:DeregisterImage", "ec2:DeleteSnapshot", "ec2:ModifyVolume",
  "ec2:CreateSecurityGroup", "ec2:AuthorizeSecurityGroupIngress", "ec2:RevokeSecurityGroupIngress", "ec2:ModifyNetworkInterfaceAttribute",
  "ec2-instance-connect:SendSSHPublicKey", "pricing:GetProducts", "iam:CreateServiceLinkedRole",
  "servicequotas:GetServiceQuota", "servicequotas:ListRequestedServiceQuotaChangeHistoryByQuota", "servicequotas:RequestServiceQuotaIncrease",
];

/** The permissions that need less than every resource. Each condition is one IAM documents for that action. */
const narrowed = [
  // What cannot be undone, only on what VM Bridge made. Not for cancelling a spot request: AWS would refuse one that is
  // already gone rather than say so, and its instance could then not be deleted.
  {
    Action: ["ec2:TerminateInstances", "ec2:DeregisterImage", "ec2:DeleteSnapshot"],
    Resource: "*",
    Condition: { Null: { [`aws:ResourceTag/${launchedKey}`]: "false" } },
  },
  // Only on what is being made, or the key could put the tag above on anything.
  { Action: ["ec2:CreateTags"], Resource: "*", Condition: { StringEquals: { "ec2:CreateAction": ["RunInstances", "CreateImage"] } } },
  // The roles AWS makes for the account's first spot machine and its first request to raise a limit.
  {
    Action: ["iam:CreateServiceLinkedRole"],
    Resource: "arn:aws:iam::*:role/aws-service-role/*",
    Condition: { StringEquals: { "iam:AWSServiceName": ["spot.amazonaws.com", "servicequotas.amazonaws.com"] } },
  },
  { Action: ["servicequotas:RequestServiceQuotaIncrease"], Resource: `arn:aws:servicequotas:*:*:${spotQuota.ServiceCode}/${spotQuota.QuotaCode}` },
];

export const awsPolicy = {
  Version: "2012-10-17",
  Statement: [
    { Action: awsPermissions.filter((action) => !narrowed.some((statement) => statement.Action.includes(action))), Resource: "*" },
    ...narrowed,
  ].map((statement) => ({ Effect: "Allow", ...statement })),
};

/**
 * Makes the IAM user "vmbridge" with `awsPolicy` and prints a new access key for it. Run again, it updates the policy, of
 * which AWS keeps five versions at most, and makes another key, of which a user can have two. In a subshell, so a failure
 * ends it and not the terminal it was pasted in. No "!", which an interactive bash replaces.
 */
const command = `(
set -e
account=$(aws sts get-caller-identity --query Account --output text)
policy="arn:aws:iam::$account:policy/vmbridge"
document='${JSON.stringify(awsPolicy)}'
if aws iam get-policy --policy-arn "$policy" >/dev/null 2>&1; then
  oldest=$(aws iam list-policy-versions --policy-arn "$policy" --query 'reverse(sort_by(Versions[?IsDefaultVersion==\`false\`], &CreateDate))[3].VersionId' --output text)
  [ "$oldest" = None ] || aws iam delete-policy-version --policy-arn "$policy" --version-id "$oldest"
  aws iam create-policy-version --policy-arn "$policy" --policy-document "$document" --set-as-default >/dev/null
else
  aws iam create-policy --policy-name vmbridge --policy-document "$document" >/dev/null
fi
aws iam get-user --user-name vmbridge >/dev/null 2>&1 || aws iam create-user --user-name vmbridge >/dev/null
aws iam attach-user-policy --user-name vmbridge --policy-arn "$policy"
key=$(aws iam create-access-key --user-name vmbridge --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text) || {
  echo "No key was made. A user can have two at most. To delete one that is not in use, then paste this again:"
  aws iam list-access-keys --user-name vmbridge --query 'AccessKeyMetadata[].AccessKeyId' --output text | tr '\\t' '\\n' | sed 's/^/aws iam delete-access-key --user-name vmbridge --access-key-id /'
  exit 1
}
read -r id secret <<< "$key"
printf '\\nAccess key ID:     %s\\nSecret access key: %s\\n' "$id" "$secret"
)`;

export const awsSetup: KeySetup = { url: "https://console.aws.amazon.com/cloudshell/home", command };
