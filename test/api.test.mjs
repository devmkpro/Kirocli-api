import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tokens = { alpha: 'a'.repeat(40), beta: 'b'.repeat(40) };

test('login helpers parse real CLI output and validate every login method', async () => {
  const { deviceChallenge, loginArgs, normalizeAuth, parseWhoami } = await import('../kiro.mjs');
  const whoami = parseWhoami({ code: 0, stderr: '', stdout: '{"accountType":"IamIdentityCenter","startUrl":"https://d-90667f942d.awsapps.com/start","region":"us-east-1","email":"x@example.com"}\n\nProfile:\nKiroProfile-us-east-1\n' });
  assert.deepEqual(whoami, { status: 'signed_in', credential: 'stored_login', account_type: 'IamIdentityCenter',
    start_url: 'https://d-90667f942d.awsapps.com/start', region: 'us-east-1' });
  assert.deepEqual(parseWhoami({ code: 1, stderr: '', stdout: '{"account":null}\n' }), { status: 'signed_out' });

  assert.deepEqual(loginArgs(normalizeAuth({ method: 'identity-center', startUrl: 'https://start.us-gov-home.awsapps.com/directory/d-1234567890', region: 'us-gov-west-1' })),
    ['login', '--use-device-flow', '--license', 'pro', '--identity-provider', 'https://start.us-gov-home.awsapps.com/directory/d-1234567890', '--region', 'us-gov-west-1']);
  assert.deepEqual(loginArgs(normalizeAuth({ method: 'external-idp', email: 'dev@hubbi.com.br' })),
    ['login', '--use-device-flow', '--identity-provider', 'dev@hubbi.com.br']);
  assert.deepEqual(loginArgs(normalizeAuth({ method: 'google' })), ['login', '--use-device-flow', '--social', 'google']);
  assert.throws(() => normalizeAuth({ method: 'api-key', keyEnv: 'KEY' }), /invalid_login/);
  assert.deepEqual(normalizeAuth({ method: 'api-key', keyEnv: 'KEY' }, { allowApiKey: true }), { method: 'api-key', keyEnv: 'KEY' });
  assert.throws(() => normalizeAuth({ method: 'external-idp', email: 'a@b.co', deviceHosts: ['bad host'] }), /invalid_login/);

  const okta = 'Open https://hubbi.okta.com/activate and enter the code displayed below.\nUser code: QWERTYUI';
  assert.deepEqual(deviceChallenge(okta), { verification_url: 'https://hubbi.okta.com/activate', user_code: 'QWERTYUI' });
  const custom = 'Open https://sso.hubbi.com.br/device/activate and enter the code: WXYZ-1234';
  assert.deepEqual(deviceChallenge(custom), {});
  assert.deepEqual(deviceChallenge(custom, { deviceHosts: ['sso.hubbi.com.br'] }),
    { verification_url: 'https://sso.hubbi.com.br/device/activate', user_code: 'WXYZ-1234' });
});

async function until(read, expected) {
  const deadline = Date.now() + 2500;
  do {
    const value = await read();
    if (expected(value)) return value;
    await setTimeout(20);
  } while (Date.now() < deadline);
  assert.fail('Expected API state did not arrive');
}

test('HTTP API isolates accounts, runs turns, resumes after restart and supports device login', { timeout: 45_000 }, async () => {
  const store = await mkdtemp(join(tmpdir(), 'kiro-api-test-'));
  const fixture = join(store, 'kiro-cli');
  const config = join(store, 'profiles.json');
  const state = join(store, 'state');
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  try {
    await writeFile(fixture, (await readFile(new URL('./fake-cli.mjs', import.meta.url), 'utf8')).replaceAll('\r\n', '\n'), { mode: 0o700 });
    await writeFile(config, JSON.stringify(Object.keys(tokens).map((id) => ({
      id, tokenEnv: 'GATEWAY_TOKEN_' + id.toUpperCase(), auth: { method: 'builder-id' },
    }))));
    async function launch() {
      child = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
        env: {
          ...process.env, KIRO_API_PORT: '0', KIRO_API_CLI: fixture, KIRO_API_PROFILES: config,
          KIRO_API_STATE_DIR: state, KIRO_API_TURN_TIMEOUT_MS: '3000', KIRO_API_MAX_CONCURRENCY: '4',
          GATEWAY_TOKEN_ALPHA: tokens.alpha, GATEWAY_TOKEN_BETA: tokens.beta,
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const port = await new Promise((resolve, reject) => {
        let output = '';
        child.stdout.on('data', (chunk) => {
          output += chunk.toString();
          const match = /listening at (\d+)/.exec(output);
          if (match) resolve(match[1]);
        });
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error('API exited: ' + code)));
      });
      const origin = 'http://127.0.0.1:' + port;
      const request = async (path, account, method = 'GET', payload) => {
        const headers = account ? { Authorization: 'Bearer ' + tokens[account] } : {};
        if (payload) headers['Content-Type'] = 'application/json';
        const res = await fetch(origin + path, {
          method, headers, body: payload && JSON.stringify(payload), signal: AbortSignal.timeout(6000),
        });
        return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
      };
      return Object.assign(request, { origin });
    }
    let api = await launch();
    assert.equal((await api('/healthz')).status, 200);
    assert.equal((await api('/v1/models')).status, 401);
    const catalog = await api('/v1/models', 'alpha');
    assert.deepEqual(catalog.body.models.map((model) => model.id), ['auto', 'alpha-model']);
    assert.equal((await api('/v1/runs', 'beta', 'POST', { model: 'alpha-model', prompt: 'test' })).status, 422);
    assert.equal((await api('/v1/runs', 'alpha', 'POST', { prompt: 'test', cwd: '/tmp' })).status, 400);

    assert.equal((await api('/v1/auth', 'alpha')).body.status, 'signed_out');
    assert.equal((await api('/v1/auth/device', 'alpha', 'POST')).status, 202);
    const challenge = await until(() => api('/v1/auth/device', 'alpha'), (res) => res.body.user_code);
    assert.equal(challenge.body.verification_url, 'https://view.awsapps.com/start/#/device');
    assert.equal(challenge.body.user_code, 'ABCD-EFGH');
    assert.equal(challenge.cache, 'no-store');
    assert.equal((await api('/v1/auth/device', 'beta')).body.status, 'idle');
    assert.equal((await api('/v1/models', 'alpha')).status, 429);
    await writeFile(join(state, 'alpha', 'home', 'complete'), '');
    const loggedIn = await until(() => api('/v1/auth/device', 'alpha'), (res) => res.body.status === 'signed_in');
    assert.equal(loggedIn.body.user_code, undefined);
    assert.equal((await api('/v1/auth', 'beta')).body.status, 'signed_out');
    assert.deepEqual((await api('/v1/auth', 'alpha')).body,
      { account: 'alpha', method: 'builder-id', status: 'signed_in', credential: 'stored_login', account_type: 'BuilderId' });
    assert.deepEqual(JSON.parse(await readFile(join(state, 'alpha', 'home', 'login-args'), 'utf8')),
      ['login', '--use-device-flow', '--license', 'free']);

    // Login choices sent in the request body.
    const loginArgs = async () => JSON.parse(await readFile(join(state, 'beta', 'home', 'login-args'), 'utf8'));
    for (const body of [
      { method: 'identity-center', start_url: 'http://hubbi.awsapps.com/start', region: 'us-east-1' },
      { method: 'identity-center', start_url: 'https://hubbi.awsapps.com/start' },
      { method: 'kiro-sso', start_url: 'https://evil.example/start/K-abc' },
      { method: 'external-idp', email: 'not-an-email' },
      { method: 'api-key' },
      { method: 'github', region: 'us-east-1' },
      { method: 'google', cwd: '/tmp' },
    ]) {
      assert.deepEqual((await api('/v1/auth/device', 'beta', 'POST', body)).body, { error: 'invalid_login' }, JSON.stringify(body));
    }
    const custom = await api('/v1/auth/device', 'beta', 'POST',
      { method: 'identity-center', start_url: 'https://hubbi.awsapps.com/start/#/', region: 'sa-east-1' });
    assert.equal(custom.status, 202);
    assert.equal(custom.body.method, 'identity-center');
    await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.user_code === 'ABCD-EFGH');
    assert.deepEqual(await loginArgs(), ['login', '--use-device-flow', '--license', 'pro',
      '--identity-provider', 'https://hubbi.awsapps.com/start/', '--region', 'sa-east-1']);
    assert.equal((await api('/v1/auth/device', 'beta', 'DELETE')).status, 202);
    await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.status === 'cancelled');

    assert.equal((await api('/v1/auth/device', 'beta', 'POST', { method: 'kiro-sso', start_url: 'kiro.dev/start/K-hubbi' })).status, 202);
    await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.user_code);
    assert.deepEqual(await loginArgs(), ['login', '--use-device-flow', '--identity-provider', 'https://kiro.dev/start/K-hubbi']);
    await api('/v1/auth/device', 'beta', 'DELETE');
    await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.status === 'cancelled');

    assert.equal((await api('/v1/auth/device', 'beta', 'POST', { method: 'github' })).status, 202);
    await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.user_code);
    assert.deepEqual(await loginArgs(), ['login', '--use-device-flow', '--social', 'github']);
    await api('/v1/auth/device', 'beta', 'DELETE');
    await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.status === 'cancelled');

    assert.equal((await api('/v1/auth/device', 'beta', 'POST', { method: 'external-idp', email: 'missing@example.com' })).status, 202);
    assert.equal((await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.status === 'failed')).body.error,
      'organization_not_found');

    assert.equal((await api('/v1/auth/device', 'beta', 'POST', {
      method: 'external-idp', email: 'dev@hubbi.com.br', region: 'us-east-1', portal_url: 'https://portal.hubbi.com.br',
    })).status, 202);
    const entra = await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.user_code);
    assert.equal(entra.body.verification_url, 'https://microsoft.com/devicelogin');
    assert.equal(entra.body.user_code, 'GZ3XKJ9QB');
    assert.deepEqual(await loginArgs(), ['login', '--use-device-flow', '--identity-provider', 'dev@hubbi.com.br', '--region', 'us-east-1']);
    assert.equal(await readFile(join(state, 'beta', 'home', 'login-portal'), 'utf8'), 'https://portal.hubbi.com.br/');
    await writeFile(join(state, 'beta', 'home', 'complete'), '');
    await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.status === 'signed_in');
    assert.equal((await api('/v1/auth', 'beta')).body.account_type, 'ExternalIdp');
    assert.equal((await api('/v1/auth/device', 'beta', 'POST', { method: 'builder-id' })).status, 202);
    assert.equal((await until(() => api('/v1/auth/device', 'beta'), (res) => res.body.status === 'failed')).body.error,
      'already_signed_in');
    assert.equal((await api('/v1/auth', 'beta', 'DELETE')).body.status, 'signed_out');
    for (const key of ['chat.enableKnowledge', 'chat.enableCodeIntelligence', 'chat.enableAutoBackground', 'chat.enableWorkflows']) {
      assert.equal(await readFile(join(state, 'beta', 'home', 'settings-' + key), 'utf8'), 'false');
    }
    const status = await api('/v1/status', 'beta');
    assert.equal(status.body.cli_version, '3.11.1');
    assert.equal(status.body.max_concurrency, 4);
    assert.equal(status.body.profile_busy, false);
    assert.equal((await api('/v1/status')).status, 401);

    const first = await api('/v1/runs', 'alpha', 'POST', { prompt: 'Review @sample' });
    assert.equal(first.status, 200);
    assert.equal(first.body.text, 'Review @sample');
    const session_id = first.body.session_id;
    assert.equal((await api('/v1/runs', 'beta', 'POST', { session_id, prompt: 'Continue' })).status, 404);
    await stop();
    api = await launch();
    const second = await api('/v1/runs', 'alpha', 'POST', { session_id, prompt: 'Continue', model: 'alpha-model' });
    assert.equal(second.body.session_id, session_id);
    assert.equal(second.body.model, 'alpha-model');
    assert.equal(second.body.text, 'Review @sample/Continue');

    const pending = api('/v1/runs', 'alpha', 'POST', { prompt: 'slow' });
    await until(() => readFile(join(state, 'alpha', 'home', 'started')).catch(() => null), Boolean);
    assert.equal((await api('/v1/runs', 'alpha', 'POST', { prompt: 'busy' })).status, 429);
    assert.equal((await api('/v1/runs', 'beta', 'POST', { prompt: 'parallel' })).status, 200);
    assert.deepEqual((await pending).body, { error: 'kiro_timeout' });
    const quota = await api('/v1/runs', 'alpha', 'POST', { prompt: 'quota' });
    assert.equal(quota.status, 429);
    assert.deepEqual(quota.body, { error: 'kiro_limit_reached' });
    assert.deepEqual((await api('/v1/runs', 'alpha', 'POST', { prompt: 'huge' })).body, { error: 'prompt_too_large' });
    assert.equal((await api('/v1/runs', 'alpha', 'POST', { prompt: 'huge' })).status, 413);
    assert.deepEqual((await api('/v1/runs', 'alpha', 'POST', { prompt: 'agent' })).body, { error: 'kiro_agent_unavailable' });
    assert.deepEqual((await api('/v1/runs', 'alpha', 'POST', { prompt: 'interrupt' })).body, { error: 'kiro_interrupted' });
    assert.equal((await api('/v1/runs', 'alpha', 'POST', { prompt: 'effort', effort: 'ultra' })).status, 400);
    const effort = await api('/v1/runs', 'alpha', 'POST', { prompt: 'effort', effort: 'high' });
    assert.equal(effort.status, 200);
    assert.equal(effort.body.effort, 'high');

    const listed = await api('/v1/sessions', 'alpha');
    assert.equal(listed.status, 200);
    assert(listed.body.sessions.some((item) => item.session_id === session_id && item.model === 'alpha-model'));
    assert.equal(listed.body.sessions[0].session_id, effort.body.session_id);
    assert.match(listed.body.sessions[0].created_at, /^\d{4}-\d\d-\d\dT/);
    assert(!(await api('/v1/sessions', 'beta')).body.sessions.some((item) => item.session_id === session_id));
    assert.equal((await api('/v1/sessions/' + session_id, 'beta', 'DELETE')).status, 404);
    assert.equal((await api('/v1/sessions/not-a-session', 'alpha', 'DELETE')).status, 404);
    assert.deepEqual((await api('/v1/sessions/' + session_id, 'alpha', 'DELETE')).body, { session_id, deleted: true });
    assert.equal((await api('/v1/sessions/' + session_id, 'alpha', 'DELETE')).status, 404);
    assert.equal((await api('/v1/runs', 'alpha', 'POST', { session_id, prompt: 'Again' })).status, 404);
    assert(!(await api('/v1/sessions', 'alpha')).body.sessions.some((item) => item.session_id === session_id));
    assert.equal((await api('/v1/auth', 'alpha', 'DELETE')).body.status, 'signed_out');
    assert.equal((await api('/v1/auth', 'alpha')).body.status, 'signed_out');

    const response = await fetch(api.origin + '/v1/runs', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + tokens.beta, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ prompt: 'stream' }),
    });
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const output = await response.text();
    assert.match(output, /event: progress\ndata: \{"status":"thinking"\}/);
    assert.match(output, /event: text_delta\ndata: \{"text":"str"\}[\s\S]*event: text_delta\ndata: \{"text":"eam"\}[\s\S]*event: done/);
    assert(!output.includes('private reasoning'));
  } finally {
    await stop();
    await rm(store, { recursive: true, force: true });
  }
});
