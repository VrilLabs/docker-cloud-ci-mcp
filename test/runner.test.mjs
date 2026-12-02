import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAUNCH_OPTIONS, autoResumeProblem, createRunner, launchRequest, lifetimeProblem, purgeOrphanSecrets } from '../runner.mjs';
import { prepareRun, reservedNames } from '../config.mjs';
import { resolveJob } from '../policy.mjs';

const sha = 'b'.repeat(40);
const ID = '22222222-2222-2222-2222-222222222222';
const GIT_TOKEN = 'ghp_PRIVATE_CLONE_TOKEN';
const NPM = 'npm_FORWARDED_SECRET';
const DEPLOY = 'staging-value-123';
const env = { BRIDGE_API_KEY: 'k'.repeat(40), DOCKER_PAT: 'dckr_pat_SECRET', GH_CLONE: GIT_TOKEN, GH_STATUS: 'ghs_STATUS_TOKEN', NPM_TOKEN: NPM, DEPLOY_ENV: DEPLOY };
const config = {
  app: {
    repo: 'https://github.com/o/private.git',
    auth: { tokenEnv: 'GH_CLONE' },
    status: { provider: 'github', tokenEnv: 'GH_STATUS' },
    tasks: {
      test: {
        script: 'npm test',
        artifacts: ['dist/'],
        forward: { NPM_TOKEN: { mode: 'inject', hosts: ['registry.npmjs.org'], header: 'Authorization', format: 'Bearer %s' }, DEPLOY_ENV: { mode: 'env' } },
      },
      plain: 'true',
    },
  },
};

const fakeDocker = (opts = {}) => {
  const log = { secrets: [], launched: [], runs: [], secretsDeleted: [], sandboxDeleted: 0 };
  const sandbox = {
    name: 'sandboxes/sbx1',
    core: { resources: { cpus: 2, memoryMib: '4096' }, createdAt: new Date() },
    effectiveFeatures: {
      lifecycle: { autoResume: false },
      timeouts: {
        initialTimeout: '3600s',
        expiresAt: new Date(Date.now() + 3600_000),
        onTimeout: 'delete',
        autoResume: false,
      },
    },
    waitUntilRunning: async () => sandbox,
    processes: { run: async spec => { log.runs.push(spec); return opts.run ? opts.run(spec) : { exitCode: 0, stdout: 'ok', stderr: '' }; } },
    files: { read: async () => new TextEncoder().encode('artifact-bytes') },
    refresh: async () => sandbox,
    delete: async () => ({ waitUntilDeleted: async () => { log.sandboxDeleted++; } }),
  };
  const client = {
    secrets: { create: async input => { if (opts.secretCreateFails) throw new Error('quota'); const s = { name: `secrets/s${log.secrets.length}`, delete: async () => { if (opts.secretDeleteFails) throw new Error('denied'); log.secretsDeleted.push(s.name); } }; log.secrets.push(input); return s; } },
    kits: { launch: async (kit, input) => { if (opts.launchFails) throw new Error(`launch failed for ${GIT_TOKEN}`); log.launched.push([kit, input]); return sandbox; } },
  };
  return { client, log };
};

const setup = async ({ docker = fakeDocker(), mock = false, fetchImpl } = {}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'runner-'));
  const saved = [];
  const fetches = [];
  const runner = createRunner({
    client: mock ? null : docker.client,
    env,
    dataDir,
    save: async j => { saved.push(JSON.stringify(j)); },
    fetch: fetchImpl || (async (url, init) => { fetches.push({ url, init }); return { ok: true, status: 201 }; }),
    limits: { maxFiles: 5, maxFileBytes: 1024, maxTotalBytes: 4096 },
  });
  return { runner, docker, saved, fetches, dataDir };
};
const jobFor = () => ({ id: ID, project: 'app', task: 'test', commit: sha, status: 'queued', stdout: '', stderr: '', created: 'now' });
const prep = (task = 'test', forward = ['NPM_TOKEN', 'DEPLOY_ENV']) => {
  const spec = resolveJob(config, 'app', task, sha, env);
  return { spec, plan: prepareRun(spec, forward, env, reservedNames(config)) };
};

test('prepareRun builds secrets, env and a redaction list without exposing the caller to values', () => {
  const { plan } = prep();
  assert.deepEqual(plan.forwarded, ['NPM_TOKEN', 'DEPLOY_ENV']);
  assert.deepEqual(plan.secrets.map(s => s.label), ['git', 'NPM_TOKEN']);
  assert.deepEqual(plan.env, { DEPLOY_ENV: DEPLOY });
  for (const v of [GIT_TOKEN, NPM, DEPLOY, env.DOCKER_PAT, env.BRIDGE_API_KEY]) assert(plan.redactions.includes(v), v);
  assert.deepEqual(prep('plain', []).plan.secrets.map(s => s.label), ['git'], 'a task that forwards nothing still gets repo auth');
});

test('real run: secrets created and attached, env-mode value only in process env, everything cleaned up, nothing leaks', async () => {
  const docker = fakeDocker({ run: async () => ({ exitCode: 0, stdout: `build ok ${NPM} ${DEPLOY} ${GIT_TOKEN} ${env.DOCKER_PAT}`, stderr: `warn ${env.BRIDGE_API_KEY}` }) });
  const { runner, saved, fetches, dataDir } = await setup({ docker });
  const { spec, plan } = prep();
  const job = jobFor();
  await runner.execute(job, spec, plan);

  assert.equal(job.status, 'passed');
  assert.equal(docker.log.secrets.length, 2);
  const [git, npm] = docker.log.secrets;
  assert.deepEqual(git, { displayName: `bridge-${ID.slice(0, 8)}-0`, serviceType: 'github', token: { value: GIT_TOKEN } });
  assert.deepEqual(npm.custom.injection, { hosts: ['registry.npmjs.org'], header: 'Authorization', format: 'Bearer %s', envVar: 'NPM_TOKEN' });
  assert.equal(npm.custom.value, NPM);

  const [kit, launch] = docker.log.launched[0];
  assert.equal(kit, 'shell');
  assert.deepEqual(launch.storage, { secrets: ['secrets/s0', 'secrets/s1'] });
  assert.equal(launch.network, undefined);

  const run = docker.log.runs[0];
  assert.deepEqual(run.env, { DEPLOY_ENV: DEPLOY }, 'only env-mode values reach the process; inject-mode never does');
  assert(!JSON.stringify(run).includes(NPM));
  assert(!JSON.stringify(run).includes(GIT_TOKEN));

  for (const v of [NPM, DEPLOY, GIT_TOKEN, env.DOCKER_PAT, env.BRIDGE_API_KEY]) {
    assert(!job.stdout.includes(v) && !job.stderr.includes(v), `log leaked ${v}`);
    assert(!saved.some(s => s.includes(v)), `persisted record leaked ${v}`);
  }
  assert(job.stdout.includes('[REDACTED]'));

  assert.deepEqual(docker.log.secretsDeleted, ['secrets/s0', 'secrets/s1']);
  assert.equal(docker.log.sandboxDeleted, 1);
  assert.equal(job.cleanup, 'deleted');
  assert.equal(job.secretsCleanup, 'deleted');
  assert.deepEqual(job.forwarded, ['NPM_TOKEN', 'DEPLOY_ENV']);

  assert.deepEqual(fetches.map(f => JSON.parse(f.init.body).state), ['pending', 'success']);
  assert(fetches.every(f => f.url === `https://api.github.com/repos/o/private/statuses/${sha}`));
  assert(!fetches.some(f => f.init.body.includes('build ok')), 'logs are never posted to the forge');
  assert.deepEqual(job.statusReports.map(r => [r.ok, r.state]), [[true, 'pending'], [true, 'success']]);
  assert(dataDir);
});

test('a failing build still reports failure and cleans up', async () => {
  const docker = fakeDocker({ run: async () => ({ exitCode: 2, stdout: '', stderr: 'boom' }) });
  const { runner, fetches } = await setup({ docker });
  const { spec, plan } = prep('test', []);
  const job = jobFor();
  await runner.execute(job, spec, plan);
  assert.equal(job.status, 'failed');
  assert.equal(job.exitCode, 2);
  assert.deepEqual(fetches.map(f => JSON.parse(f.init.body).state), ['pending', 'failure']);
  assert.equal(docker.log.secretsDeleted.length, 1);
});

test('launch failure: error status published, secrets deleted, error message scrubbed', async () => {
  const docker = fakeDocker({ launchFails: true });
  const { runner, fetches, saved } = await setup({ docker });
  const { spec, plan } = prep();
  const job = jobFor();
  await runner.execute(job, spec, plan);
  assert.equal(job.status, 'error');
  assert(!job.error.includes(GIT_TOKEN));
  assert(job.error.includes('[REDACTED]'));
  assert.deepEqual(docker.log.secretsDeleted, ['secrets/s0', 'secrets/s1']);
  assert.equal(JSON.parse(fetches.at(-1).init.body).state, 'error');
  assert(!saved.some(s => s.includes(GIT_TOKEN)));
});

test('secret creation failure aborts before any sandbox exists and deletes what was created', async () => {
  const docker = fakeDocker({ secretCreateFails: true });
  const { runner } = await setup({ docker });
  const { spec, plan } = prep();
  const job = jobFor();
  await runner.execute(job, spec, plan);
  assert.equal(job.status, 'error');
  assert.equal(docker.log.launched.length, 0);
});

test('a secret that cannot be deleted is surfaced loudly', async () => {
  const docker = fakeDocker({ secretDeleteFails: true });
  const { runner } = await setup({ docker });
  const { spec, plan } = prep('test', []);
  const job = jobFor();
  await runner.execute(job, spec, plan);
  assert.match(job.secretsCleanup, /^FAILED/);
  assert.equal(job.status, 'passed', 'cleanup trouble does not rewrite the build result');
});

test('artifacts are collected, stored and described on the job', async () => {
  const docker = fakeDocker({ run: async spec => (spec.args[2].includes('readlink') ? { exitCode: 0, stdout: 'dist/a.bin\n', stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' }) });
  const { runner } = await setup({ docker });
  const { spec, plan } = prep('test', []);
  const job = jobFor();
  await runner.execute(job, spec, plan);
  assert.equal(job.artifacts.length, 1);
  assert.deepEqual([job.artifacts[0].path, job.artifacts[0].size], ['dist/a.bin', 14]);
  assert.equal(job.artifactsError, undefined);
});

test('status failures never fail the build and are recorded', async () => {
  const { runner } = await setup({ fetchImpl: async () => ({ ok: false, status: 403 }) });
  const { spec, plan } = prep('test', []);
  const job = jobFor();
  await runner.execute(job, spec, plan);
  assert.equal(job.status, 'passed');
  assert(job.statusReports.every(r => r.ok === false && r.httpStatus === 403));
});

const goodSandbox = (now = Date.now()) => ({
  core: { resources: { cpus: 2, memoryMib: '4096' } },
  effectiveFeatures: { lifecycle: { autoResume: false }, timeouts: { initialTimeout: '3600s', expiresAt: new Date(now + 3600_000), onTimeout: 'delete', autoResume: false } },
});

test('auto-resume in force is lifecycle ?? timeouts and must be strictly false', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');
  const check = (lifecycle, timeouts) => {
    const s = goodSandbox(now);
    if (lifecycle === 'delete-object') delete s.effectiveFeatures.lifecycle;
    else if (lifecycle === undefined) delete s.effectiveFeatures.lifecycle.autoResume;
    else s.effectiveFeatures.lifecycle.autoResume = lifecycle;
    if (timeouts === undefined) delete s.effectiveFeatures.timeouts.autoResume;
    else s.effectiveFeatures.timeouts.autoResume = timeouts;
    return lifetimeProblem(s, { now });
  };
  // Accepted: the effective value in force is boolean false.
  assert.equal(check(false, false), null);
  assert.equal(check(false, undefined), null, 'current responses report the flag under lifecycle only');
  assert.equal(check(undefined, false), null, 'older responses report it under timeouts');
  assert.equal(check(null, false), null);
  assert.equal(check('delete-object', false), null);
  // Unknown: Docker says an absent value is unknown, not disabled.
  assert.equal(check(undefined, undefined), 'auto-resume setting is unknown (lifecycle=absent timeouts=absent)');
  assert.equal(check(null, undefined), 'auto-resume setting is unknown (lifecycle=null timeouts=absent)');
  assert.equal(check('delete-object', undefined), 'auto-resume setting is unknown (lifecycle=absent timeouts=absent)');
  // Enabled in either field is refused even when the other says false.
  assert.equal(check(true, false), 'auto-resume is enabled (lifecycle=true timeouts=false)');
  assert.equal(check(false, true), 'auto-resume is enabled (lifecycle=false timeouts=true)');
  assert.equal(check(undefined, true), 'auto-resume is enabled (lifecycle=absent timeouts=true)');
  // Malformed values are refused with fixed shape labels only.
  assert.equal(check(false, null), 'auto-resume setting is malformed (lifecycle=false timeouts=null)', 'timeouts.autoResume is not nullable');
  assert.equal(check(null, null), 'auto-resume setting is malformed (lifecycle=null timeouts=null)');
  assert.equal(check(undefined, null), 'auto-resume setting is malformed (lifecycle=absent timeouts=null)');
  assert.equal(check('false', false), 'auto-resume setting is malformed (lifecycle=string timeouts=false)');
  assert.equal(check(false, 0), 'auto-resume setting is malformed (lifecycle=false timeouts=number)');
  assert.equal(check(false, { enabled: false }), 'auto-resume setting is malformed (lifecycle=false timeouts=object)');
  assert.equal(check([false], false), 'auto-resume setting is malformed (lifecycle=array timeouts=false)');
  assert.equal(autoResumeProblem({ lifecycle: 'off', timeouts: { autoResume: false } }), 'auto-resume setting is malformed (lifecycle=malformed-string timeouts=false)');
  assert.equal(autoResumeProblem({ lifecycle: null, timeouts: { autoResume: false } }), 'auto-resume setting is malformed (lifecycle=malformed-null timeouts=false)');
});

test('auto-resume reasons never carry response text or object keys', () => {
  const secret = 'ghp_SECRETtoken1234567890';
  for (const features of [
    { lifecycle: { autoResume: secret }, timeouts: { autoResume: false } },
    { lifecycle: { autoResume: false }, timeouts: { autoResume: { [secret]: secret } } },
    { lifecycle: secret, timeouts: { autoResume: false } },
    { lifecycle: { autoResume: [secret] }, timeouts: { autoResume: secret } },
  ]) {
    const reason = autoResumeProblem(features);
    assert.match(reason, /^auto-resume setting is malformed \(lifecycle=[a-z-]+ timeouts=[a-z]+\)$/);
    assert.equal(reason.includes('SECRET'), false);
  }
});

test('lifetimeProblem accepts only the requested lifetime, action and size', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');
  assert.equal(lifetimeProblem(goodSandbox(now), { now }), null);
  const omittedAutoResume = goodSandbox(now);
  delete omittedAutoResume.effectiveFeatures.timeouts.autoResume;
  delete omittedAutoResume.effectiveFeatures.lifecycle.autoResume;
  assert.match(lifetimeProblem(omittedAutoResume, { now }), /unknown/, 'an absent effective auto-resume flag is unknown, not disabled');
  assert.equal(lifetimeProblem({ ...goodSandbox(now), effectiveFeatures: { ...goodSandbox(now).effectiveFeatures, timeouts: { ...goodSandbox(now).effectiveFeatures.timeouts, expiresAt: new Date(now + 3600_000).toISOString() } } }, { now }), null);
  const bad = [
    s => { delete s.effectiveFeatures.timeouts; },
    s => { s.effectiveFeatures.timeouts.onTimeout = 'stop'; },
    s => { s.effectiveFeatures.timeouts.autoResume = true; },
    s => { s.effectiveFeatures.lifecycle.autoResume = true; },
    s => { s.effectiveFeatures.timeouts.initialTimeout = '7200s'; },
    s => { s.effectiveFeatures.timeouts.initialTimeout = undefined; },
    s => { s.effectiveFeatures.timeouts.expiresAt = undefined; },
    s => { s.effectiveFeatures.timeouts.expiresAt = new Date(now + 3600_000 + 121_000); },
    s => { s.core.resources = { cpus: 4, memoryMib: '8192' }; },
    s => { delete s.core; },
  ];
  for (const [i, mutate] of bad.entries()) {
    const s = goodSandbox(now);
    mutate(s);
    assert.equal(typeof lifetimeProblem(s, { now }), 'string', `mutation ${i} must be refused`);
  }
  assert.match(lifetimeProblem(goodSandbox(now), { now, latestExpiryMs: now + 60_000 }), /reserved window/);
});

test('a sandbox whose effective lifetime differs is deleted before repository code runs', async () => {
  const docker = fakeDocker();
  const launches = [];
  const launch = docker.client.kits.launch;
  docker.client.kits.launch = async (kit, input, options) => {
    launches.push({ input, options });
    const sandbox = await launch(kit, input);
    sandbox.effectiveFeatures.timeouts.onTimeout = 'stop';
    return sandbox;
  };
  const { runner } = await setup({ docker });
  const { spec, plan } = prep('test', []);
  const job = jobFor();
  await runner.execute(job, spec, plan);
  assert.equal(job.status, 'error');
  assert.match(job.error, /lifetime check failed \(timeout action is not delete\); repository code was not run/);
  assert.equal(docker.log.runs.length, 0);
  assert.equal(docker.log.sandboxDeleted, 1);
  assert.equal(job.cleanup, 'deleted');
  assert.deepEqual(launches[0].input.lifecycle, { timeoutMs: 3_600_000, onTimeout: 'delete', autoResume: false });
  assert.deepEqual(launches[0].options, { timeoutMs: 120_000, maxRetries: 0 });
  assert.deepEqual(launchRequest(['secrets/a']).storage, { secrets: ['secrets/a'] });
  assert.equal(Object.isFrozen(LAUNCH_OPTIONS), true);
});

test('real run accepts the lifecycle-only effective flag and refuses an absent one before running code', async () => {
  const run = async mutate => {
    const docker = fakeDocker();
    const launch = docker.client.kits.launch;
    docker.client.kits.launch = async (...args) => { const sandbox = await launch(...args); mutate(sandbox.effectiveFeatures); return sandbox; };
    const { runner } = await setup({ docker });
    const { spec, plan } = prep('plain', []);
    const job = jobFor();
    await runner.execute(job, spec, plan);
    return { job, docker };
  };
  const lifecycleOnly = await run(f => { delete f.timeouts.autoResume; });
  assert.equal(lifecycleOnly.job.status, 'passed');
  assert.equal(lifecycleOnly.docker.log.runs.length, 1);
  const absent = await run(f => { delete f.timeouts.autoResume; delete f.lifecycle.autoResume; });
  assert.equal(absent.job.status, 'error');
  assert.match(absent.job.error, /lifetime check failed \(auto-resume setting is unknown \(lifecycle=absent timeouts=absent\)\); repository code was not run/);
  assert.equal(absent.docker.log.runs.length, 0);
  assert.equal(absent.docker.log.sandboxDeleted, 1);
});

test('startup purge deletes only old bridge-* stored secrets, never another instance\'s in-flight ones', async () => {
  const deleted = [];
  const NOW = Date.parse('2026-01-01T12:00:00Z');
  const OLD = new Date(NOW - 60 * 60_000);
  const FRESH = new Date(NOW - 5 * 60_000);
  const make = (displayName, createdAt = OLD, fail = false) => ({ displayName, createdAt, delete: async () => { if (fail) throw new Error('denied'); deleted.push(displayName); } });
  const all = [
    make('bridge-0a1b2c3d-0'), make('my-own-secret'), make('bridge-notahexid-1'), make('bridge-deadbeef-12'),
    make('bridge-cafebabe-0', OLD, true), make('bridge-0a1b2c3d-0-extra'), { delete: async () => deleted.push('nameless') },
    make('bridge-feedface-0', FRESH), make('bridge-badc0ffe-0', undefined), make('bridge-badc0de0-0', new Date('nonsense')),
  ];
  all[8].createdAt = undefined;
  const client = { secrets: { all: () => ({ async *[Symbol.asyncIterator]() { yield* all; } }) } };
  const out = await purgeOrphanSecrets(client, { now: () => NOW });
  assert.deepEqual(deleted, ['bridge-0a1b2c3d-0', 'bridge-deadbeef-12']);
  assert.deepEqual(out, { purged: ['bridge-0a1b2c3d-0', 'bridge-deadbeef-12'], failed: ['bridge-cafebabe-0'] });
  const all2 = [make('bridge-feedface-1', FRESH)];
  const eager = await purgeOrphanSecrets({ secrets: { all: () => ({ async *[Symbol.asyncIterator]() { yield* all2; } }) } }, { now: () => NOW, minAgeMs: 0 });
  assert.deepEqual(eager.purged, ['bridge-feedface-1'], 'minAgeMs is adjustable');
});

test('mock mode: no Docker, no forge calls, forwarding still validated up front', async () => {
  const { runner, fetches } = await setup({ mock: true });
  const { spec, plan } = prep();
  const job = jobFor();
  await runner.execute(job, spec, plan);
  assert.equal(job.status, 'passed');
  assert.match(job.stdout, /Mock CI/);
  assert.equal(fetches.length, 0);
  assert.deepEqual(job.forwarded, ['NPM_TOKEN', 'DEPLOY_ENV']);
  assert.throws(() => prepareRun(resolveJob(config, 'app', 'test', sha, env), ['HOME'], env, reservedNames(config)), /not forwardable/);
});
