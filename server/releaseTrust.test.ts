/** @vitest-environment node */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const CALLERS = ['publish-latest.yml', 'publish-nightly.yml', 'publish-tag.yml'];
const BUILD_WORKFLOW = 'docker-publish.yml';
const TRUSTED_ENVIRONMENT = 'tutto-docker-release';
const RELEASE_SECRETS = ['TUTTO_DOCKERHUB_RELEASE_TOKEN', 'TUTTO_DOCKERHUB_RELEASE_USERNAME'];
const MASTER_DISPATCH = [
  "github.repository == 'i7Gamer/Tutto'",
  "github.event_name == 'workflow_dispatch'",
  "github.ref == 'refs/heads/master'",
  'github.ref_protected',
];

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface Job {
  if?: string;
  environment?: string;
  needs?: string | string[];
  uses?: string;
  with?: Record<string, unknown>;
  secrets?: string | Record<string, string>;
  steps?: Step[];
}

interface Workflow {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
}

const workflow = (file: string): Workflow => parse(readFileSync(
  path.join(__dirname, '..', '.github', 'workflows', file), 'utf8',
)) as Workflow;

function job(w: Workflow, key: string): Job {
  const found = w.jobs[key];
  if (!found) throw new Error('Missing workflow job ' + key);
  return found;
}

const checkout = (j: Job): Step | undefined => j.steps?.find(s => s.uses?.startsWith('actions/checkout@'));

describe('the Docker publisher trusts the server-side dispatch, not a caller-supplied source ref', () => {
  it.each(CALLERS)('%s calls from protected master and maps only the release secrets', (file) => {
    const w = workflow(file);
    expect(Object.keys(w.on)).toEqual(['workflow_dispatch']);
    const publish = job(w, 'publish');
    for (const term of MASTER_DISPATCH) expect(publish.if).toContain(term);
    expect(publish.uses).toBe('./.github/workflows/' + BUILD_WORKFLOW);
    expect(publish.with).not.toHaveProperty('ref');
    expect(publish.secrets).toEqual(Object.fromEntries(RELEASE_SECRETS.map(
      name => [name, '${{ secrets.' + name + ' }}'],
    )));
  });

  it('pins the version and validation inputs before any release source is used', () => {
    const version = job(workflow('publish-latest.yml'), 'version');
    const verify = job(workflow(BUILD_WORKFLOW), 'verify');
    for (const j of [version, verify]) {
      for (const term of MASTER_DISPATCH) expect(j.if).toContain(term);
      const co = checkout(j);
      expect(co?.uses).toMatch(/^actions\/checkout@[\da-f]{40}$/);
      expect(co?.with).toMatchObject({ref: '${{ github.sha }}', 'persist-credentials': false});
    }
    for (const name of CALLERS) {
      expect(verify.if).toContain('i7Gamer/Tutto/.github/workflows/' + name + '@refs/heads/master');
    }
    const onlyScripts = verify.steps?.flatMap(s => s.run ? [s.run] : []) ?? [];
    expect(onlyScripts[0]).toContain('git fetch --no-tags --depth=1 origin refs/heads/master');
    expect(onlyScripts[0]).toContain('[ "${sha}" != "${GITHUB_SHA}" ]');
    expect(onlyScripts[0]).toContain('[ "${sha}" != "$(git rev-parse FETCH_HEAD)" ]');
  });

  it('keeps registry operations behind verification and the protected deployment Environment', () => {
    const w = workflow(BUILD_WORKFLOW);
    const reusable = w.on['workflow_call'] as {
      inputs?: Record<string, unknown>;
      secrets?: Record<string, unknown>;
    };
    expect(Object.keys(reusable.inputs ?? {})).toEqual(['tags']);
    expect(Object.keys(reusable.secrets ?? {}).sort()).toEqual(RELEASE_SECRETS);
    const build = job(w, 'build');
    const merge = job(w, 'merge');
    expect(job(w, 'verify').environment).toBeUndefined();
    expect(build.environment).toBe(TRUSTED_ENVIRONMENT);
    expect(merge.environment).toBe(TRUSTED_ENVIRONMENT);
    expect(build.needs).toBe('verify');
    expect(merge.needs).toEqual(expect.arrayContaining(['verify', 'build']));
    expect(checkout(build)?.with).toMatchObject({
      ref: '${{ needs.verify.outputs.sha }}', 'persist-credentials': false,
    });
    const steps = build.steps ?? [];
    const smoke = steps.findIndex(s => s.name === 'Smoke test the image');
    const scan = steps.findIndex(s => s.name === 'Scan the image for vulnerabilities');
    const login = steps.findIndex(s => s.uses?.startsWith('docker/login-action@'));
    const push = steps.findIndex(s => s.name === 'Push image by digest');
    expect(smoke).toBeGreaterThan(-1);
    expect(scan).toBeGreaterThan(smoke);
    expect(login).toBeGreaterThan(scan);
    expect(push).toBeGreaterThan(login);
    for (const j of [build, merge]) {
      const dock = j.steps?.find(s => s.uses?.startsWith('docker/login-action@'));
      expect(dock?.with).toMatchObject({
        username: '${{ secrets.TUTTO_DOCKERHUB_RELEASE_USERNAME }}',
        password: '${{ secrets.TUTTO_DOCKERHUB_RELEASE_TOKEN }}',
      });
    }
  });
});
