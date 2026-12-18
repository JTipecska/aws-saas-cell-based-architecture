#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FisExperimentsStack } from '../lib/fis-experiments-stack';

const app = new cdk.App();
const cellId = app.node.tryGetContext('cellId');
const tenantId = app.node.tryGetContext('tenantId');
const targetAz = app.node.tryGetContext('targetAz');
const targetGroupArn = app.node.tryGetContext('targetGroupArn');

if (!cellId || !tenantId || !targetGroupArn) {
  throw new Error('Pass --context cellId=<cell id> --context tenantId=<tenant id> --context targetGroupArn=<target group arn>');
}

new FisExperimentsStack(app, 'FisExperiments', {
  cellId,
  tenantId,
  targetAz,
  targetGroupArn,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
