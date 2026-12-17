#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import assert from 'node:assert/strict';

const args = process.argv.slice(2);
const authFile = join(process.env.HOME, 'test-login');
const account = process.env.HOME.split('/').at(-2);
assert(!Object.keys(process.env).some((name) => name.startsWith('GATEWAY_TOKEN')));
assert.equal(process.env.KIRO_HOME, join(process.env.HOME, '.kiro'));
assert.equal(process.env.KIRO_LOG_LEVEL, 'error');
assert.equal(process.env.KIRO_HEADLESS_WORKFLOW_TIMEOUT_SECS, process.env.KIRO_HEADLESS_JOB_TIMEOUT_SECS);
if (args[0] === '--version') {
  console.log('kiro-cli 3.11.1');
} else if (args[0] === 'settings') {
  assert.equal(args.length, 3);
  await writeFile(join(process.env.HOME, 'settings-' + args[1]), args[2]);
} else if (args[0] === 'whoami') {
  assert.deepEqual(args, ['whoami', '--format', 'json']);
  try {
    await readFile(authFile);
    const login = JSON.parse(await readFile(join(process.env.HOME, 'login-args'), 'utf8'));
    const accountType = login.includes('--social') ? 'Social'
      : login.includes('--license') && login.includes('pro') ? 'IamIdentityCenter'
        : login.includes('--identity-provider') ? 'ExternalIdp' : 'BuilderId';
    console.log(JSON.stringify({ accountType, email: 'user@example.com' }) + '\n\nProfile:\nbuilder');
  } catch {
    console.log(JSON.stringify({ account: null }));
    process.exitCode = 1;
  }
} else if (args[0] === 'chat' && args[1] === '--delete-session') {
  try {
    await rm(args[2]);
  } catch {
    console.error('Error: chat session ' + args[2] + ' not found');
    process.exitCode = 1;
  }
} else if (args[0] === 'logout') {
  await rm(authFile, { force: true });
} else if (args[0] === 'login') {
  assert.deepEqual(args.slice(0, 2), ['login', '--use-device-flow']);
  await writeFile(join(process.env.HOME, 'login-args'), JSON.stringify(args));
  await writeFile(join(process.env.HOME, 'login-portal'), process.env.KIRO_AUTH_PORTAL_URL ?? '');
  if (args.includes('missing@example.com')) {
    console.error("error: OAuth error: No organization sign-in was found. Check what you entered, or ask your administrator for your organization's start URL.");
    process.exit(1);
  }
  if (args.includes('--identity-provider') && args[args.indexOf('--identity-provider') + 1].includes('@')) {
    console.error('Enter the code displayed by your identity provider.');
    console.error('To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code GZ3XKJ9QB to authenticate.');
  } else {
    console.error('Open https://evilawsapps.com/device and ignore unrelated text');
    console.error('Open https://view.awsapps.com/start/#/device and confirm the following code: ABCD-EFGH');
  }
  while (true) {
    try { await readFile(join(process.env.HOME, 'complete')); break; } catch { await setTimeout(20); }
  }
  await writeFile(authFile, '');
} else if (args.includes('--list-models')) {
  console.log(JSON.stringify({ default_model: 'auto', models: [
    { model_id: 'auto', model_name: 'Auto' },
    { model_id: account + '-model', model_name: account },
  ] }));
} else {
  assert(args.includes('--v3') && args.includes('--no-interactive'));
  assert(!args.includes('--trust-all-tools'));
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = Buffer.concat(chunks).toString();
  const prompt = JSON.parse(input.slice(input.indexOf('\n') + 1));
  const resume = args.indexOf('--resume-id');
  const id = resume === -1 ? randomUUID() : args[resume + 1];
  if (resume === -1) {
    const agent = JSON.parse(await readFile(join(process.env.HOME, '.kiro/agents/kiro-api-development.json')));
    assert(args.includes(agent.name));
    assert.deepEqual(agent.tools, []);
    assert.equal(agent.includeMcpJson, false);
  }
  if (prompt === 'quota') {
    console.log(JSON.stringify({ type: 'runError', data: { retryErrorType: 'THROTTLING', message: 'private error details' } }));
    process.exitCode = 1;
  } else if (prompt === 'huge') {
    console.log(JSON.stringify({ type: 'runError', data: { stage: 'prompt', message: 'private' } }));
    console.error("Error: the prompt does not fit in the model's context window");
    process.exitCode = 1;
  } else if (prompt === 'agent') {
    console.error('agent "kiro-api-development" not found, stopping (exit 4)');
    process.exitCode = 4;
  } else if (prompt === 'interrupt') {
    console.log(JSON.stringify({ type: 'runInterrupted', data: { sessionId: id } }));
  } else {
    const effort = args.indexOf('--effort');
    if (prompt === 'effort') assert.equal(args[effort + 1], 'high');
    else assert.equal(effort, -1);
    if (prompt === 'stream') {
      const update = (sessionUpdate, text) => console.log(JSON.stringify({ type: 'sessionUpdate', data: {
        update: { sessionUpdate, content: { type: 'text', text } },
      } }));
      update('agent_thought_chunk', 'private reasoning');
      update('agent_message_chunk', 'str');
      await setTimeout(80);
      update('agent_message_chunk', 'eam');
    }
    if (prompt === 'slow') {
      await writeFile(join(process.env.HOME, 'started'), '');
      await setTimeout(10_000);
    }
    if (prompt.includes('@')) assert(!input.includes('@'));
    const prior = resume === -1 ? '' : await readFile(id, 'utf8');
    await writeFile(id, prompt);
    console.log(JSON.stringify({ type: 'runFinished', data: {
      sessionId: id, status: 'success', stopReason: 'end_turn', finalText: prior ? prior + '/' + prompt : prompt,
    } }));
  }
}
