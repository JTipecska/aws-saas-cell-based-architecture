// aws-cdk-lib bundles its own minimatch. npm overrides do not replace bundled
// dependencies, so remove the vulnerable nested copy after installation. Node
// then resolves the patched top-level minimatch installed by package.json.
const fs = require('fs');
const path = require('path');

const lockPath = path.join(process.cwd(), 'package-lock.json');
if (fs.existsSync(lockPath)) {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const bundledLockEntry = 'node_modules/aws-cdk-lib/node_modules/minimatch';
  if (lock.packages && lock.packages[bundledLockEntry]) {
    delete lock.packages[bundledLockEntry];
    fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    console.log('Removed bundled minimatch from package-lock.json.');
  }
}

const bundledMinimatch = path.join(
  process.cwd(),
  'node_modules',
  'aws-cdk-lib',
  'node_modules',
  'minimatch',
);

if (fs.existsSync(bundledMinimatch)) {
  fs.rmSync(bundledMinimatch, { recursive: true, force: true });
  console.log('Removed aws-cdk-lib bundled minimatch; using the patched top-level version.');
}