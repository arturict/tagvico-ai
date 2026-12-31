'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const buildDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tagvico-web-build-'));
try {
  const environment = { ...process.env, TAGVICO_BUILD_DATA_ROOT: buildDataDir };
  delete environment.TAGVICO_DATA_DIR;
  const result = spawnSync(process.execPath, [require.resolve('next/dist/bin/next'), 'build'], {
    cwd: process.cwd(),
    // Next builds routes in parallel worker processes. Give each worker its own
    // disposable database and JWT secret instead of racing on shared state.
    env: environment,
    stdio: 'inherit',
    windowsHide: true
  });
  process.exitCode = result.status === 0 ? 0 : 1;

  // Packages the web build did not bundle are loaded at runtime. The Docker image
  // only has production dependencies, so each one must be listed there.
  const external = path.join(process.cwd(), '.next/node_modules');
  const production = require(path.join(process.cwd(), 'package.json')).dependencies;
  const names = !process.exitCode && fs.existsSync(external) ? fs.readdirSync(external) : [];
  const packages = names.flatMap((name) => name.startsWith('@')
    ? fs.readdirSync(path.join(external, name)).map((child) => `${name}/${child}`)
    : [name]).map((name) => name.replace(/-[0-9a-f]{16}$/, ''));
  const missing = packages.filter((name) => !(name in production));
  if (missing.length) {
    console.error(`Move to "dependencies" in package.json, the web server loads it at runtime: ${missing.join(', ')}`);
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(buildDataDir, { recursive: true, force: true });
}
