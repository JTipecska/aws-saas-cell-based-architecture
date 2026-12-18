#!/bin/bash
# Starts one example FIS experiment and waits for it to finish.
#
# Usage: bash fis/scripts/run-experiment.sh <ecs-task-stop|ec2-terminate|az-impairment|aurora-failover>
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
source "$REPO_DIR/scripts/lib/deployment-guard.sh"
export AWS_REGION="$CDK_DEFAULT_REGION"

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <ecs-task-stop|ec2-terminate|az-impairment|aurora-failover>" >&2
  exit 1
fi

case "$1" in
  ecs-task-stop) OUTPUT_KEY=EcsTaskStopTemplateId ;;
  ec2-terminate) OUTPUT_KEY=Ec2TerminateTemplateId ;;
  az-impairment) OUTPUT_KEY=AzImpairmentTemplateId ;;
  aurora-failover) OUTPUT_KEY=AuroraFailoverTemplateId ;;
  *) echo "Unknown scenario: $1" >&2; exit 1 ;;
esac

export AWS_REGION="$CDK_DEFAULT_REGION"
TEMPLATE_ID=$(aws cloudformation describe-stacks --stack-name FisExperiments \
  --query "Stacks[0].Outputs[?OutputKey=='$OUTPUT_KEY'].OutputValue | [0]" --output text)
if [[ -z "$TEMPLATE_ID" || "$TEMPLATE_ID" == "None" ]]; then
  echo "Deploy the FisExperiments stack first" >&2
  exit 1
fi

EXPERIMENT_ID=$(aws fis start-experiment --experiment-template-id "$TEMPLATE_ID" \
  --query 'experiment.id' --output text)
echo "Started $1 experiment $EXPERIMENT_ID"

while true; do
  STATUS=$(aws fis get-experiment --id "$EXPERIMENT_ID" --query 'experiment.state.status' --output text)
  echo "Experiment status: $STATUS"
  case "$STATUS" in
    completed) exit 0 ;;
    stopped) echo "Experiment was stopped (stop condition or manual stop)"; exit 0 ;;
    failed) aws fis get-experiment --id "$EXPERIMENT_ID" --query 'experiment.state' --output json; exit 1 ;;
  esac
  sleep 15
done
