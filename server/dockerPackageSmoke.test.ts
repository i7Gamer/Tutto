/** @vitest-environment node */
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const WORKFLOW_PATH = '.github/workflows/docker-package-smoke.yml';
const PACKAGE_INPUTS = ['.dockerignore', 'Dockerfile', 'package.json', 'package-lock.json',
  'server/package.json', 'server/package-lock.json', 'server/packaging.test.ts', WORKFLOW_PATH,
  'server/dockerPackageSmoke.test.ts'];
const NATIVE_PLATFORMS = [
  { platform: 'linux/amd64', runner: 'ubuntu-24.04' },
  { platform: 'linux/arm64', runner: 'ubuntu-24.04-arm' },
];
const JOB_TIMEOUT_MINUTES = 25;
const EXPECTED_STEP_COUNT = 3;
const READ_ONLY = { contents: 'read' };
const PINNED_CHECKOUT = /^actions\/checkout@[0-9a-f]{40}$/;

it('builds and starts both native PR images without credentials or publication', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', WORKFLOW_PATH), 'utf8');
  const workflow = parse(source);
  expect(Object.keys(workflow.on)).toEqual(['pull_request']);
  expect(workflow.on.pull_request.paths.toSorted()).toEqual(PACKAGE_INPUTS.toSorted());
  expect(workflow.permissions).toEqual(READ_ONLY);
  expect(Object.keys(workflow.jobs)).toEqual(['smoke']);
  const job = workflow.jobs.smoke;
  expect(job.permissions).toBeUndefined();
  expect(job.environment).toBeUndefined();
  expect(job.strategy.matrix.include).toEqual(NATIVE_PLATFORMS);
  expect(job['runs-on']).toBe('${{ matrix.runner }}');
  expect(job['timeout-minutes']).toBe(JOB_TIMEOUT_MINUTES);
  const [checkout, build, start] = job.steps;
  expect(job.steps).toHaveLength(EXPECTED_STEP_COUNT);
  expect(checkout.uses).toMatch(PINNED_CHECKOUT);
  expect(checkout.with).toEqual({ ref: '${{ github.event.pull_request.head.sha }}', 'persist-credentials': false });
  expect(build.run).toContain('docker build ');
  expect(build.run).toContain('docker image inspect ');
  expect(start.run).toContain('docker run ');
  expect(start.run).toContain('--network none');
  expect(start.run).toContain('.State.Health.Status');
  expect(start.run).toContain('docker exec ');
  expect(start.run).toContain('require("sqlite3")');
  expect(start.run).toContain('transformSync');
  expect(start.run).toContain('docker rm --force --volumes');
  expect(source).not.toMatch(/secrets\.|docker\s+(?:push|login)\b|--push\b|pull_request_target/);
});
