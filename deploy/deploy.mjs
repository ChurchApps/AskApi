// Deploys ask-api with plain CloudFormation (replaces the Serverless Framework, same stack, same logical IDs).
// Needs only Node built-ins and the AWS CLI (preinstalled on GitHub-hosted runners).
//
//   node deploy/deploy.mjs package  --stage Demo   zip dist/ + layer/ and render the template into .deploy/ (no AWS)
//   node deploy/deploy.mjs plan     --stage Demo   package, create a change set, print it, run the gate, delete it
//   node deploy/deploy.mjs deploy   --stage Demo   package, upload, change set, gate, execute, wait
//   node deploy/deploy.mjs rollback --stage Demo --release <id>   redeploy a release recorded by an earlier deploy
//   node deploy/deploy.mjs releases --stage Demo   list recorded releases (newest first)
//
// Run `yarn build && yarn build-layer` first (the CI workflows do). The stack is ask-api-<Stage> in us-east-2;
// zips and templates go to the stack's own ServerlessDeploymentBucket under cfn/ask-api/<Stage>/.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const SERVICE = "ask-api";
const STAGES = { Demo: "demo", Staging: "staging", Prod: "prod" };
const REGION = process.env.AWS_REGION || "us-east-2";
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, ".deploy");
// Function package: the compiled app plus the files it reads at runtime. node_modules come from the layer.
const CODE_FILES = ["lambda.js", "package.json", "dist", "config"];
const LAYER_DIR = "layer";
const LAYER_SKIP = new Set(["nodejs/.yarn"]); // Yarn install state: not needed at runtime and not deterministic

// Change-set gate. Anything not listed here fails the plan/deploy before it is executed.
// Lambda versions, the layer version and the API Gateway deployment are immutable and rotate on every
// code/dependency change, exactly as they did under Serverless.
const ALLOWED = {
  "AWS::Lambda::Function": ["Modify"], // code, layers, config; never a replacement (checked below)
  "AWS::Lambda::Version": ["Add", "Remove"], // DeletionPolicy Retain: removed versions stay published
  "AWS::Lambda::LayerVersion": ["Modify"], // new content = new layer version (Replacement=True), as under Serverless
  "AWS::ApiGateway::Deployment": ["Add", "Remove"]
};
const MAY_REPLACE = new Set(["AWS::Lambda::Version", "AWS::Lambda::LayerVersion", "AWS::ApiGateway::Deployment"]);

const fail = (msg) => {
  console.error(`\n[deploy] ERROR: ${msg}`);
  process.exit(1);
};
const log = (msg) => console.log(`[deploy] ${msg}`);
const sha256 = (buf, enc = "hex") => createHash("sha256").update(buf).digest(enc);

function aws(args, { json = true, allowFail = false } = {}) {
  try {
    const out = execFileSync("aws", [...args, "--region", REGION, ...(json ? ["--output", "json"] : [])], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"]
    });
    return json && out.trim() ? JSON.parse(out) : out;
  } catch (e) {
    if (allowFail) return null;
    fail(`aws ${args.slice(0, 2).join(" ")} failed:\n${(e.stderr || e.message).toString().trim()}`);
  }
}

// ---------- packaging (deterministic: sorted entries, fixed timestamps and modes, so equal input = equal zip) ----------

function listFiles(base, rel, skip, out) {
  const abs = join(base, rel);
  const st = statSync(abs); // follows symlinks (node_modules/.bin), as Serverless did
  if (st.isDirectory()) {
    for (const name of readdirSync(abs).sort()) {
      const child = rel ? `${rel}/${name}` : name;
      if (!skip.has(child)) listFiles(base, child, skip, out);
    }
  } else if (st.isFile()) out.push({ name: rel, mode: st.mode & 0o111 ? 0o755 : 0o644 });
  return out;
}

function zip(base, entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01 00:00
  for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const data = readFileSync(join(base, e.name));
    const comp = deflateRawSync(data, { level: 9 });
    const name = Buffer.from(e.name, "utf8");
    const crc = crc32(data);
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(0x0800, 6); // UTF-8 names
    hdr.writeUInt16LE(8, 8); // deflate
    hdr.writeUInt16LE(0, 10);
    hdr.writeUInt16LE(DOS_DATE, 12);
    hdr.writeUInt32LE(crc, 14);
    hdr.writeUInt32LE(comp.length, 18);
    hdr.writeUInt32LE(data.length, 22);
    hdr.writeUInt16LE(name.length, 26);
    hdr.writeUInt16LE(0, 28);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(0x0314, 4); // made by Unix, so the external attributes carry the file mode
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(DOS_DATE, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(((0o100000 | e.mode) << 16) >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    locals.push(hdr, name, comp);
    central.push(cen, name);
    offset += hdr.length + name.length + comp.length;
  }
  const cenSize = central.reduce((n, b) => n + b.length, 0);
  const count = entries.length;
  if (count > 0xffff || offset > 0xffffffff) fail("zip too large for a non-Zip64 archive");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(cenSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

function packageArtifacts() {
  for (const f of ["dist/src/app.js", "lambda.js", "layer/nodejs/node_modules"]) {
    try {
      statSync(join(ROOT, f));
    } catch {
      fail(`${f} is missing: run yarn build && yarn build-layer first`);
    }
  }
  const code = zip(ROOT, CODE_FILES.flatMap((f) => listFiles(ROOT, f, new Set(), [])));
  const layerFiles = listFiles(join(ROOT, LAYER_DIR), "", LAYER_SKIP, []);
  const layer = zip(join(ROOT, LAYER_DIR), layerFiles);
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "api.zip"), code);
  writeFileSync(join(OUT, "dependencies.zip"), layer);
  log(`api.zip ${(code.length / 1e6).toFixed(1)} MB, dependencies.zip ${(layer.length / 1e6).toFixed(1)} MB (${layerFiles.length} files)`);
  return { code, layer };
}

// ---------- template ----------

// The Lambda version and API Gateway deployment get content-hashed logical IDs (Serverless used a hash and a
// timestamp): a new ID publishes a new version / redeploys the stage, an unchanged one leaves them alone.
function renderTemplate(params) {
  const t = JSON.parse(readFileSync(join(ROOT, "deploy/template.json"), "utf8"));
  const fn = t.Resources.ApiLambdaFunction.Properties;
  const versionHash = sha256(JSON.stringify({ fn: { ...fn, Code: undefined }, params: { ...params } }), "base64").replace(/[^A-Za-z0-9]/g, "");
  const apiParts = Object.fromEntries(Object.entries(t.Resources).filter(([, r]) => /^AWS::ApiGateway::(Method|Resource|RestApi)$/.test(r.Type)));
  const deploymentHash = sha256(JSON.stringify({ apiParts, stage: params.Stage })).slice(0, 16);
  const rename = { ApiLambdaVersion: `ApiLambdaVersion${versionHash}`, ApiGatewayDeployment: `ApiGatewayDeployment${deploymentHash}` };
  const swapRefs = (v) => {
    if (Array.isArray(v)) return v.map(swapRefs);
    if (v && typeof v === "object") {
      if (typeof v.Ref === "string" && rename[v.Ref]) return { Ref: rename[v.Ref] };
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swapRefs(x)]));
    }
    return v;
  };
  const resources = {};
  for (const [id, r] of Object.entries(t.Resources)) resources[rename[id] || id] = swapRefs(r);
  return { ...t, Resources: resources, Outputs: swapRefs(t.Outputs) };
}

function buildRelease(stage) {
  const { code, layer } = packageArtifacts();
  const layerHash = sha256(layer);
  const params = {
    Stage: stage,
    AppEnv: STAGES[stage],
    CodeS3Key: `cfn/${SERVICE}/${stage}/api-${sha256(code)}.zip`,
    CodeSha256: sha256(code, "base64"),
    LayerS3Key: `cfn/${SERVICE}/${stage}/dependencies-${layerHash}.zip`,
    LayerHash: layerHash
  };
  const template = renderTemplate(params);
  writeFileSync(join(OUT, "template.json"), JSON.stringify(template, null, 2) + "\n");
  writeFileSync(join(OUT, "parameters.json"), JSON.stringify(params, null, 2) + "\n");
  log(`rendered .deploy/template.json for ${SERVICE}-${stage}`);
  return { template, params };
}

// ---------- CloudFormation ----------

const stackName = (stage) => `${SERVICE}-${stage}`;

function deploymentBucket(stage) {
  const r = aws(["cloudformation", "describe-stack-resource", "--stack-name", stackName(stage), "--logical-resource-id", "ServerlessDeploymentBucket"]);
  return r.StackResourceDetail.PhysicalResourceId;
}

function createChangeSet(stage, template, params) {
  const stack = stackName(stage);
  const name = `${stack}-cfn-${Date.now()}`;
  const tplFile = join(OUT, "changeset-template.json");
  const paramFile = join(OUT, "changeset-parameters.json");
  writeFileSync(tplFile, JSON.stringify(template));
  writeFileSync(paramFile, JSON.stringify(Object.entries(params).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }))));
  if (statSync(tplFile).size > 51200) fail("template is over the 51,200 byte TemplateBody limit");
  aws([
    "cloudformation", "create-change-set",
    "--stack-name", stack,
    "--change-set-name", name,
    "--change-set-type", "UPDATE", // never creates a stack: fails if ask-api-<Stage> doesn't exist
    "--template-body", `file://${tplFile}`,
    "--parameters", `file://${paramFile}`,
    "--capabilities", "CAPABILITY_IAM", "CAPABILITY_NAMED_IAM",
    "--tags", `Key=STAGE,Value=${stage}` // the tag Serverless set
  ]);
  log(`created change set ${name}, waiting for it`);
  aws(["cloudformation", "wait", "change-set-create-complete", "--stack-name", stack, "--change-set-name", name], { json: false, allowFail: true });
  let cs = aws(["cloudformation", "describe-change-set", "--stack-name", stack, "--change-set-name", name]);
  const changes = [...cs.Changes];
  while (cs.NextToken) {
    cs = aws(["cloudformation", "describe-change-set", "--stack-name", stack, "--change-set-name", name, "--next-token", cs.NextToken]);
    changes.push(...cs.Changes);
  }
  return { name, status: cs.Status, reason: cs.StatusReason || "", changes };
}

function deleteChangeSet(stage, name) {
  aws(["cloudformation", "delete-change-set", "--stack-name", stackName(stage), "--change-set-name", name], { json: false });
  log(`deleted change set ${name}`);
}

// Prints every change (attribute names only, never property values, so no environment values reach the log)
// and returns the list of gate violations.
function reviewChanges(changes) {
  const problems = [];
  // CloudFormation flags everything that reads a modified resource's attributes as a possible ("Dynamic") change.
  // A Lambda function updated in place keeps its ARN, so changes caused only by <Function>.Arn are no-ops.
  const inPlaceFunctions = new Set(
    changes.map((x) => x.ResourceChange).filter((c) => c.ResourceType === "AWS::Lambda::Function" && c.Action === "Modify" && c.Replacement === "False").map((c) => c.LogicalResourceId)
  );
  const onlyStableArnKnockOn = (c) =>
    c.Action === "Modify" &&
    c.Details?.length > 0 &&
    c.Details.every((d) => d.Evaluation === "Dynamic" && d.ChangeSource === "ResourceAttribute" && /^(\w+)\.Arn$/.test(d.CausingEntity || "") && inPlaceFunctions.has(d.CausingEntity.split(".")[0]));
  console.log("\n=== Change set ===");
  for (const { ResourceChange: c } of changes) {
    const details = (c.Details || []).map((d) => {
      const t = d.Target || {};
      return `${t.Attribute}${t.Name ? `.${t.Name}` : ""}${t.RequiresRecreation && t.RequiresRecreation !== "Never" ? ` (recreate: ${t.RequiresRecreation})` : ""} <- ${d.ChangeSource || "?"}${d.CausingEntity ? `:${d.CausingEntity}` : ""} [${d.Evaluation}]`;
    });
    console.log(`${c.Action.padEnd(7)} ${c.ResourceType.padEnd(28)} ${c.LogicalResourceId}${c.Replacement ? `  Replacement=${c.Replacement}` : ""}`);
    for (const d of details) console.log(`          ${d}`);
    if (onlyStableArnKnockOn(c)) {
      console.log("          (no-op: only re-reads the ARN of a function updated in place)");
      continue;
    }
    const allowed = c.ResourceType === "AWS::IAM::Role" && c.LogicalResourceId === "ApiRuntimeRole"
      ? ["Add", "Modify"] : ALLOWED[c.ResourceType] || [];
    if (!allowed.includes(c.Action)) problems.push(`${c.Action} ${c.ResourceType} ${c.LogicalResourceId} is not an expected change`);
    else if (c.Replacement && c.Replacement !== "False" && !MAY_REPLACE.has(c.ResourceType)) problems.push(`${c.LogicalResourceId} would be replaced (Replacement=${c.Replacement})`);
  }
  console.log(`=== ${changes.length} change(s) ===\n`);
  return problems;
}

function stackEvents(stage, since) {
  const ev = aws(["cloudformation", "describe-stack-events", "--stack-name", stackName(stage), "--max-items", "60"]).StackEvents || [];
  return ev.filter((e) => new Date(e.Timestamp) >= since).reverse();
}

// ---------- S3 ----------

function upload(bucket, key, file, contentType) {
  aws(["s3api", "put-object", "--bucket", bucket, "--key", key, "--body", file, "--server-side-encryption", "AES256", "--content-type", contentType]);
}

const releasesPrefix = (stage) => `cfn/${SERVICE}/${stage}/releases/`;

function listReleases(stage, bucket) {
  const r = aws(["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", releasesPrefix(stage)]);
  return (r?.Contents || [])
    .filter((o) => o.Key.endsWith("/release.json"))
    .map((o) => o.Key.slice(releasesPrefix(stage).length, -"/release.json".length))
    .sort()
    .reverse();
}

// Keeps the artifacts of the newest KEEP releases (the rollback window) and deletes older cfn/ objects.
// Objects Serverless left under serverless/ask-api/ are not touched.
const KEEP = 10;
function prune(stage, bucket) {
  const releases = listReleases(stage, bucket);
  const keepReleases = new Set(releases.slice(0, KEEP));
  const keepKeys = new Set();
  for (const id of keepReleases) {
    const tmp = join(OUT, "release-read.json");
    aws(["s3api", "get-object", "--bucket", bucket, "--key", `${releasesPrefix(stage)}${id}/release.json`, tmp]);
    const { params } = JSON.parse(readFileSync(tmp, "utf8"));
    keepKeys.add(params.CodeS3Key).add(params.LayerS3Key);
  }
  const all = [];
  let token;
  do {
    const r = aws(["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", `cfn/${SERVICE}/${stage}/`, ...(token ? ["--continuation-token", token] : [])]);
    all.push(...(r?.Contents || []).map((o) => o.Key));
    token = r?.NextContinuationToken;
  } while (token);
  const stale = all.filter((k) => {
    if (k.startsWith(releasesPrefix(stage))) return !keepReleases.has(k.slice(releasesPrefix(stage).length).split("/")[0]);
    return !keepKeys.has(k);
  });
  for (let i = 0; i < stale.length; i += 500) {
    const file = join(OUT, "delete.json");
    writeFileSync(file, JSON.stringify({ Objects: stale.slice(i, i + 500).map((Key) => ({ Key })), Quiet: true }));
    aws(["s3api", "delete-objects", "--bucket", bucket, "--delete", `file://${file}`]);
  }
  if (stale.length) log(`pruned ${stale.length} old object(s) beyond the newest ${KEEP} releases`);
}

// ---------- commands ----------

function planOrDeploy(stage, { template, params }, { execute, record }) {
  const stack = stackName(stage);
  if (params.Stage !== stage || params.AppEnv !== STAGES[stage] ||
      template.Resources.ApiLambdaFunction.Properties.Role["Fn::GetAtt"]?.[0] !== "ApiRuntimeRole" ||
      !template.Resources.ApiRuntimeRole) fail("Refusing a release without the stage-specific Ask role");
  const bucket = deploymentBucket(stage);
  log(`stack ${stack}, deployment bucket ${bucket}`);
  if (execute && record) {
    upload(bucket, params.CodeS3Key, join(OUT, "api.zip"), "application/zip");
    upload(bucket, params.LayerS3Key, join(OUT, "dependencies.zip"), "application/zip");
    log(`uploaded ${params.CodeS3Key} and ${params.LayerS3Key}`);
  }
  const cs = createChangeSet(stage, template, params);
  if (cs.status === "FAILED") {
    if (/didn't contain changes|No updates are to be performed/i.test(cs.reason)) {
      log("no changes: the stack already matches this build");
      deleteChangeSet(stage, cs.name);
      return;
    }
    deleteChangeSet(stage, cs.name);
    fail(`change set failed: ${cs.reason}`);
  }
  const problems = reviewChanges(cs.changes);
  if (problems.length) {
    deleteChangeSet(stage, cs.name);
    fail(`change set gate failed, nothing was executed:\n  ${problems.join("\n  ")}`);
  }
  log("change set gate passed");
  if (!execute) {
    deleteChangeSet(stage, cs.name);
    log("plan only: change set not executed");
    return;
  }
  const started = new Date(Date.now() - 5000);
  aws(["cloudformation", "execute-change-set", "--stack-name", stack, "--change-set-name", cs.name], { json: false });
  log("executing change set, waiting for the stack update");
  const waited = aws(["cloudformation", "wait", "stack-update-complete", "--stack-name", stack], { json: false, allowFail: true });
  const status = aws(["cloudformation", "describe-stacks", "--stack-name", stack]).Stacks[0];
  for (const e of stackEvents(stage, started)) {
    console.log(`  ${e.Timestamp} ${e.LogicalResourceId} ${e.ResourceStatus}${e.ResourceStatusReason ? ` (${e.ResourceStatusReason})` : ""}`);
  }
  if (waited === null || status.StackStatus !== "UPDATE_COMPLETE") fail(`stack ended in ${status.StackStatus}`);
  if (record) {
    // Record the release (template + parameters; the zips are content-addressed) so it can be redeployed later.
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${(process.env.GITHUB_SHA || "local").slice(0, 12)}`;
    const file = join(OUT, "release.json");
    writeFileSync(file, JSON.stringify({ id, commit: process.env.GITHUB_SHA || null, template, params }));
    upload(bucket, `${releasesPrefix(stage)}${id}/release.json`, file, "application/json");
    log(`recorded release ${id}`);
    prune(stage, bucket);
  }
  for (const o of status.Outputs || []) if (o.OutputKey === "ServiceEndpoint") log(`endpoint ${o.OutputValue}`);
  log(`${stack} updated`);
}

const [cmd, ...rest] = process.argv.slice(2);
const opt = (name) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const stage = opt("stage");
if (!STAGES[stage]) fail(`--stage must be one of ${Object.keys(STAGES).join(", ")}`);
mkdirSync(OUT, { recursive: true });

switch (cmd) {
  case "package":
    buildRelease(stage);
    break;
  case "plan":
    planOrDeploy(stage, buildRelease(stage), { execute: false });
    break;
  case "deploy":
    planOrDeploy(stage, buildRelease(stage), { execute: true, record: true });
    break;
  case "releases":
    for (const id of listReleases(stage, deploymentBucket(stage))) console.log(id);
    break;
  case "rollback": {
    const id = opt("release");
    if (!id) fail("--release <id> is required (see: releases --stage <Stage>)");
    const bucket = deploymentBucket(stage);
    const file = join(OUT, "release.json");
    aws(["s3api", "get-object", "--bucket", bucket, "--key", `${releasesPrefix(stage)}${id}/release.json`, file]);
    const release = JSON.parse(readFileSync(file, "utf8"));
    log(`rolling ${stackName(stage)} back to release ${id} (commit ${release.commit})`);
    planOrDeploy(stage, release, { execute: !rest.includes("--plan"), record: false });
    break;
  }
  default:
    fail("usage: node deploy/deploy.mjs <package|plan|deploy|releases|rollback> --stage <Demo|Staging|Prod> [--release <id>] [--plan]");
}
