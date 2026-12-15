#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { FisExperimentsStack } from '../lib/fis-experiments-stack';

const app = new cdk.App();
const cellId = app.node.tryGetContext('cellId');
const tenantId = app.node.tryGetContext('tenantId');
const targetAz = app.node.tryGetContext('targetAz');

if (!cellId || !tenantId) {
  throw new Error('Pass --context cellId=<cell id> --context tenantId=<tenant id>');
}

new FisExperimentsStack(app, 'FisExperiments', {
  cellId,
  tenantId,
  targetAz,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
