#!/bin/sh
# Creates the audit log table in Amazon DynamoDB if it does not exist yet (idempotent).
# Run by the dynamodb-init service of docker compose, or by hand with the aws cli configured:
#   AUDIT_TABLE=eventflow-audit-log sh infra/dynamodb/create-table.sh
# Never fails the stack: without valid AWS credentials it only prints a warning.
set -u

TABLE="${AUDIT_TABLE:-eventflow-audit-log}"
REGION="${AWS_REGION:-us-east-1}"

if [ -z "${AWS_ACCESS_KEY_ID:-}" ]; then
  echo "[dynamodb-init] WARNING: AWS credentials not set in .env — audit log disabled"
  exit 0
fi

if aws dynamodb describe-table --region "$REGION" --table-name "$TABLE" >/dev/null 2>&1; then
  echo "[dynamodb-init] table $TABLE already exists"
  exit 0
fi

echo "[dynamodb-init] creating table $TABLE"
if ! aws dynamodb create-table \
  --region "$REGION" \
  --table-name "$TABLE" \
  --billing-mode PAY_PER_REQUEST \
  --attribute-definitions \
    AttributeName=pk,AttributeType=S \
    AttributeName=sk,AttributeType=S \
    AttributeName=actorId,AttributeType=S \
  --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE \
  --global-secondary-indexes '[{
    "IndexName": "actor-index",
    "KeySchema": [{"AttributeName": "actorId", "KeyType": "HASH"}, {"AttributeName": "sk", "KeyType": "RANGE"}],
    "Projection": {"ProjectionType": "ALL"}
  }]' >/dev/null; then
  echo "[dynamodb-init] WARNING: could not create $TABLE (expired credentials?)"
  exit 0
fi

aws dynamodb wait table-exists --region "$REGION" --table-name "$TABLE"
echo "[dynamodb-init] table $TABLE ready"
