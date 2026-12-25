"""Set up the speech servers of the website on AWS. Run it again after a change in worker.py.

  python3 deploy.py --bucket <bucket of the website> --image <AMI from setup.sh> --region <region> [--profile <name>]

A new file below jobs/ (a recording started) or warm/now (somebody opened the page) calls a small function, which starts
a spot server. The server writes the text while people talk, and deletes itself after 4 minutes with no work. With no
visitors, nothing runs. Each 30 minutes the function also
removes a server that has no work, in case one failed at start.
"""
import argparse
import base64
import gzip
import io
import json
import pathlib
import subprocess
import time
import zipfile

NAME = "meetings-ai-worker"
MAX_SERVERS = 4
MEETINGS_PER_SERVER = 3
KINDS = ["c8g.2xlarge", "m8g.2xlarge", "c7g.2xlarge", "m7g.2xlarge"]
FUNCTION = f'''import boto3, os, time
def handler(event, context):
    asg, s3, bucket = boto3.client("autoscaling"), boto3.client("s3"), os.environ["BUCKET"]
    jobs = s3.list_objects_v2(Bucket=bucket, Prefix="jobs/").get("KeyCount", 0)
    warm = s3.list_objects_v2(Bucket=bucket, Prefix="warm/now").get("Contents")
    visit = bool(warm) and time.time() - warm[0]["LastModified"].timestamp() < 90
    now = asg.describe_auto_scaling_groups(AutoScalingGroupNames=["{NAME}"])["AutoScalingGroups"][0]["DesiredCapacity"]
    want = min(max(-(-jobs // {MEETINGS_PER_SERVER}), int(visit)), {MAX_SERVERS})
    if want > now or (want == 0 and now and "Records" not in event):
        asg.set_desired_capacity(AutoScalingGroupName="{NAME}", DesiredCapacity=want)
    return {{"jobs": jobs, "visit": visit, "before": now, "want": want}}
'''

a = argparse.ArgumentParser()
for x in ("--bucket", "--image", "--region"):
    a.add_argument(x, required=True)
a.add_argument("--profile")
args = a.parse_args()


def aws(*cmd, ok=(), data=None):
    base = ["aws", "--region", args.region, "--output", "json"] + (["--profile", args.profile] if args.profile else [])
    p = subprocess.run([*base, *cmd], capture_output=True, text=True)
    if p.returncode:
        if any(o in p.stderr for o in ok):
            return None
        raise SystemExit(f"{' '.join(cmd[:2])}: {p.stderr.strip()}")
    return json.loads(p.stdout) if p.stdout.strip() else {}


account = aws("sts", "get-caller-identity")["Account"]
group_arn = f"arn:aws:autoscaling:{args.region}:{account}:autoScalingGroup:*:autoScalingGroupName/{NAME}"
bucket_arn = f"arn:aws:s3:::{args.bucket}"


def role(name, service, statements, managed):
    trust = {"Version": "2012-10-17", "Statement": [{"Effect": "Allow", "Principal": {"Service": service}, "Action": "sts:AssumeRole"}]}
    new = aws("iam", "create-role", "--role-name", name, "--assume-role-policy-document", json.dumps(trust), ok=["EntityAlreadyExists"])
    aws("iam", "attach-role-policy", "--role-name", name, "--policy-arn", f"arn:aws:iam::aws:policy/{managed}")
    aws("iam", "put-role-policy", "--role-name", name, "--policy-name", "work", "--policy-document", json.dumps({"Version": "2012-10-17", "Statement": statements}))
    return bool(new)


new = role(NAME, "ec2.amazonaws.com", [
    {"Effect": "Allow", "Action": "s3:ListBucket", "Resource": bucket_arn},
    {"Effect": "Allow", "Action": "s3:GetObject", "Resource": f"{bucket_arn}/system/*"},
    {"Effect": "Allow", "Action": ["s3:GetObject", "s3:DeleteObject"], "Resource": [f"{bucket_arn}/{p}" for p in ("audio/*", "jobs/*", "claims/*", "warm/*", "meetings/*/live.json")]},
    {"Effect": "Allow", "Action": "s3:PutObject", "Resource": [f"{bucket_arn}/{p}" for p in ("claims/*", "warm/ready", "meetings/*/live.json", "meetings/*/transcript.json")]},
    {"Effect": "Allow", "Action": "autoscaling:TerminateInstanceInAutoScalingGroup", "Resource": group_arn},
], "AmazonSSMManagedInstanceCore")
if aws("iam", "create-instance-profile", "--instance-profile-name", NAME, ok=["EntityAlreadyExists"]):
    aws("iam", "add-role-to-instance-profile", "--instance-profile-name", NAME, "--role-name", NAME)
new |= role(f"{NAME}-start", "lambda.amazonaws.com", [
    {"Effect": "Allow", "Action": "s3:ListBucket", "Resource": bucket_arn, "Condition": {"StringLike": {"s3:prefix": ["jobs/*", "warm/*"]}}},
    {"Effect": "Allow", "Action": "autoscaling:DescribeAutoScalingGroups", "Resource": "*"},
    {"Effect": "Allow", "Action": "autoscaling:SetDesiredCapacity", "Resource": group_arn},
], "service-role/AWSLambdaBasicExecutionRole")
if new:
    time.sleep(12)  # a new role needs some seconds before other services see it

vpc = aws("ec2", "describe-vpcs", "--filters", "Name=isDefault,Values=true")["Vpcs"][0]["VpcId"]
found = aws("ec2", "describe-security-groups", "--filters", f"Name=group-name,Values={NAME}")["SecurityGroups"]
group = found[0]["GroupId"] if found else aws("ec2", "create-security-group", "--group-name", NAME, "--description", "Meeting Notes speech workers, no inbound", "--vpc-id", vpc)["GroupId"]
subnets = ",".join(s["SubnetId"] for s in aws("ec2", "describe-subnets", "--filters", f"Name=vpc-id,Values={vpc}", "Name=default-for-az,Values=true")["Subnets"])

code = base64.b64encode(gzip.compress(pathlib.Path(__file__).with_name("worker.py").read_bytes())).decode()
start = f"""#!/bin/bash
# The early service of the image and cloud-init both run this script. Only the first one goes on.
exec 9> /run/meeting-notes.lock && flock -n 9 || exit 0
mkdir -p /dev/shm/w && cd /dev/shm/w
echo {code} | base64 -d | gunzip > worker.py
export BUCKET={args.bucket} AWS_DEFAULT_REGION={args.region} AWS_REGION={args.region}
export WHISPER_MODEL=/dev/shm/w/model PYTHONPATH=/dev/shm/w/lib MAX_JOBS={MEETINGS_PER_SERVER + 1}
set -o pipefail
# After an error, try again on this server. The console of the server keeps the log when the server is gone.
for try in 1 2 3 4 5; do
  if [ -f ready ] || {{ s5cmd cat s3://{args.bucket}/system/worker.tar | tar x && touch ready; }}; then python3 -u worker.py && break; fi
  sleep 2
done 2>&1 | tee /var/log/worker.log > /dev/console
poweroff
"""
assert len(start) < 16000, "user data has a limit of 16 KB"
template = {
    "ImageId": args.image, "IamInstanceProfile": {"Name": NAME}, "SecurityGroupIds": [group],
    "UserData": base64.b64encode(start.encode()).decode(), "InstanceInitiatedShutdownBehavior": "terminate",
    "MetadataOptions": {"HttpTokens": "required", "HttpPutResponseHopLimit": 1},
    "TagSpecifications": [{"ResourceType": "instance", "Tags": [{"Key": "Name", "Value": NAME}]}],
}
if aws("ec2", "create-launch-template", "--launch-template-name", NAME, "--launch-template-data", json.dumps(template), ok=["AlreadyExists"]) is None:
    aws("ec2", "create-launch-template-version", "--launch-template-name", NAME, "--launch-template-data", json.dumps(template))
policy = {
    "LaunchTemplate": {"LaunchTemplateSpecification": {"LaunchTemplateName": NAME, "Version": "$Latest"}, "Overrides": [{"InstanceType": k} for k in KINDS]},
    "InstancesDistribution": {"OnDemandBaseCapacity": 0, "OnDemandPercentageAboveBaseCapacity": 0, "SpotAllocationStrategy": "price-capacity-optimized"},
}
exists = aws("autoscaling", "describe-auto-scaling-groups", "--auto-scaling-group-names", NAME)["AutoScalingGroups"]
aws("autoscaling", "update-auto-scaling-group" if exists else "create-auto-scaling-group", "--auto-scaling-group-name", NAME,
    "--mixed-instances-policy", json.dumps(policy), "--min-size", "0", "--max-size", str(MAX_SERVERS), "--vpc-zone-identifier", subnets)

pack = io.BytesIO()
with zipfile.ZipFile(pack, "w") as z:
    info = zipfile.ZipInfo("index.py")
    info.external_attr = 0o644 << 16
    z.writestr(info, FUNCTION)
path = pathlib.Path("/tmp") / f"{NAME}.zip"
path.write_bytes(pack.getvalue())
fn = f"{NAME}-start"
if aws("lambda", "create-function", "--function-name", fn, "--runtime", "python3.13", "--handler", "index.handler", "--timeout", "20",
       "--role", f"arn:aws:iam::{account}:role/{fn}", "--environment", json.dumps({"Variables": {"BUCKET": args.bucket}}),
       "--zip-file", f"fileb://{path}", ok=["ResourceConflict"]) is None:
    aws("lambda", "update-function-code", "--function-name", fn, "--zip-file", f"fileb://{path}")
path.unlink()
aws("lambda", "wait", "function-active-v2", "--function-name", fn)
arn = f"arn:aws:lambda:{args.region}:{account}:function:{fn}"
aws("lambda", "add-permission", "--function-name", fn, "--statement-id", "bucket", "--action", "lambda:InvokeFunction", "--principal", "s3.amazonaws.com",
    "--source-arn", bucket_arn, "--source-account", account, ok=["ResourceConflict"])
rule = aws("events", "put-rule", "--name", fn, "--schedule-expression", "rate(30 minutes)")["RuleArn"]
aws("lambda", "add-permission", "--function-name", fn, "--statement-id", "clock", "--action", "lambda:InvokeFunction", "--principal", "events.amazonaws.com",
    "--source-arn", rule, ok=["ResourceConflict"])
aws("events", "put-targets", "--rule", fn, "--targets", json.dumps([{"Id": "start", "Arn": arn}]))
aws("s3api", "put-bucket-notification-configuration", "--bucket", args.bucket, "--notification-configuration", json.dumps({"LambdaFunctionConfigurations": [
    {"Id": prefix[:4], "LambdaFunctionArn": arn, "Events": ["s3:ObjectCreated:*"], "Filter": {"Key": {"FilterRules": [{"Name": "prefix", "Value": prefix}]}}}
    for prefix in ("jobs/", "warm/now")]}))
aws("s3api", "put-bucket-lifecycle-configuration", "--bucket", args.bucket, "--lifecycle-configuration", json.dumps({"Rules": [
    {"ID": "old-sound", "Status": "Enabled", "Filter": {"Prefix": "audio/"}, "Expiration": {"Days": 7}}]}))
print("ready")
