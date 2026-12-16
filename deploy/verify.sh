#!/usr/bin/env bash
set -euo pipefail
stage=$1
[[ $stage =~ ^(Prod|Demo|Staging)$ ]]
fn="ask-api-$stage-api"
aws lambda get-function-configuration --function-name "$fn" --output json |
  jq -e --arg stage "$stage" '.State=="Active" and .LastUpdateStatus=="Successful" and
    (.Role | endswith("/ask-api-"+$stage+"-runtime")) and
    (.Environment.Variables.APP_ENV==($stage|ascii_downcase)) and
    (.Environment.Variables|has("CONNECTION_STRING")|not)' >/dev/null
result=$(mktemp)
trap 'rm -f "$result"' EXIT
aws lambda invoke --function-name "$fn" --cli-binary-format raw-in-base64-out \
 --payload '{"httpMethod":"POST","path":"/query/people","body":"{}","headers":{"Content-Type":"application/json","host":"localhost"},"requestContext":{"identity":{"sourceIp":"127.0.0.1"}}}' "$result" >/dev/null
jq -e '.statusCode == 401' "$result" >/dev/null
echo "Verified stage-specific Ask role and rejected unauthenticated request"
