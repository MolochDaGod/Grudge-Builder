import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');

test('vercel config includes the grudge.studio production aliases', () => {
  const vercelConfigText = fs.readFileSync(path.join(root, 'vercel.json'), 'utf8');
  const vercelConfig = JSON.parse(
    vercelConfigText,
  );
  assert.ok(vercelConfig.alias.includes('grudge.studio'));
  assert.ok(vercelConfig.alias.includes('www.grudge.studio'));
  assert.equal(vercelConfigText.includes('"source": "/api/:path*"'), false);
  assert.ok(
    vercelConfigText.indexOf('"source": "/api/multiplayer/:path*"') <
      vercelConfigText.indexOf('"source": "/api/(.*)"'),
  );
});

test('production release workflow verifies and probes apex production domains', () => {
  const workflow = fs.readFileSync(
    path.join(root, '.github/workflows/production-release.yml'),
    'utf8',
  );
  const deploymentProbe = fs.readFileSync(
    path.join(root, 'scripts/probe-deployments.mjs'),
    'utf8',
  );

  for (const domain of [
    'grudge.studio',
    'www.grudge.studio',
    'grudgewarlords.com',
    'client.grudge-studio.com',
  ]) {
    assert.match(workflow, new RegExp(domain.replace(/\./g, '\\.')));
  }

  assert.match(deploymentProbe, /https:\/\/grudge\.studio/);
  assert.match(deploymentProbe, /https:\/\/www\.grudge\.studio/);
  assert.match(workflow, /vercel deploy --prebuilt --prod --skip-domain --yes/);
  assert.match(workflow, /vercel promote "\$RELEASE_URL" --yes/);
});

function jobBody(workflow, name) {
  const marker = `\n  ${name}:\n`;
  const start = workflow.indexOf(marker);
  assert.ok(start >= 0, `missing job ${name}`);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z0-9-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

test('production deploys are manual, confirmed, and no other workflow uploads Railway', () => {
  const workflowDir = path.join(root, '.github/workflows');
  const workflow = fs.readFileSync(path.join(workflowDir, 'production-release.yml'), 'utf8');
  const onBlock = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\nconcurrency:'));
  const triggerKeys = [...onBlock.matchAll(/^ {2}([A-Za-z0-9_]+):/gm)].map((match) => match[1]);
  assert.deepEqual(triggerKeys, ['workflow_dispatch']);
  assert.match(onBlock, /confirm:\n\s+description:.*\n\s+required: true/);

  const confirm = jobBody(workflow, 'confirm');
  assert.match(confirm, /CONFIRM: \$\{\{ inputs\.confirm \}\}/);
  assert.match(confirm, /GIT_REF: \$\{\{ inputs\.git_ref \}\}/);
  assert.match(confirm, /set -euo pipefail/);
  assert.match(confirm, /"\$CONFIRM" != "deploy-production"/);
  assert.match(confirm, /git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main/);
  assert.match(confirm, /git-path shallow/);
  assert.match(confirm, /git rev-parse --verify --quiet "refs\/remotes\/origin\/main\^\{commit\}"/);
  assert.match(confirm, /git merge-base --is-ancestor "\$sha" "refs\/remotes\/origin\/main\^\{commit\}"/);
  assert.doesNotMatch(confirm, /git fetch --no-tags origin main\n/);
  assert.doesNotMatch(confirm, /merge-base --is-ancestor "\$sha" origin\/main/);
  assert.doesNotMatch(confirm, /run:[\s\S]*\$\{\{ inputs\./);

  const validate = jobBody(workflow, 'validate');
  assert.match(validate, /name: Only commits on main deploy/);
  assert.match(validate, /DEPLOY_SHA: \$\{\{ needs\.confirm\.outputs\.sha \}\}/);
  assert.match(validate, /set -euo pipefail/);
  assert.match(validate, /git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main/);
  assert.match(validate, /git rev-parse --verify --quiet "refs\/remotes\/origin\/main\^\{commit\}"/);
  assert.match(validate, /git merge-base --is-ancestor "\$DEPLOY_SHA" "refs\/remotes\/origin\/main\^\{commit\}"/);
  assert.doesNotMatch(validate, /git fetch --no-tags origin main\n/);
  assert.doesNotMatch(validate, /merge-base --is-ancestor "\$DEPLOY_SHA" origin\/main/);

  for (const name of ['deploy-api', 'deploy-client']) {
    const body = jobBody(workflow, name);
    assert.match(body, /inputs\.confirm == 'deploy-production'/);
    assert.match(body, /environment:\n {6}name: production\n/);
  }

  const client = jobBody(workflow, 'deploy-client');
  assert.match(client, /needs: \[confirm, validate, deploy-api\]/);
  assert.match(client, /needs\.deploy-api\.result == 'success'/);
  assert.doesNotMatch(client, /always\(\)/);
  assert.doesNotMatch(workflow, /client may still ship/);
  assert.doesNotMatch(workflow, /does not wait on the Railway job/);

  assert.match(workflow, /GitHub Environment named production/);
  assert.doesNotMatch(workflow, /RAILWAY_TOKEN repository secret/);
  assert.doesNotMatch(workflow, /save it as RAILWAY_TOKEN under GitHub Settings, Secrets and variables, Actions/);

  for (const file of fs.readdirSync(workflowDir).filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))) {
    const text = fs.readFileSync(path.join(workflowDir, file), 'utf8');
    if (file === 'production-release.yml') {
      assert.match(text, /railway up --ci/);
      continue;
    }
    assert.equal(text.includes('railway up'), false, `${file} must not run railway up`);
    assert.equal(text.includes('@railway/cli'), false, `${file} must not install the Railway CLI`);
    assert.equal(text.includes('92f039ec-2cce-4e1e-b06a-dd0ac6256d70'), false, `${file} must not target the production Railway project`);
    assert.equal(/--service\s+grudge-api/.test(text), false, `${file} must not deploy service grudge-api`);
  }
});
