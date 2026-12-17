import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readdir, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import {
  agentName, ApiError, applySettings, deviceChallenge, efforts, loginArgs, loginEnv, minimumCliVersion, normalizeAuth,
  parseCatalog, parseCompletion, parseVersion, parseWhoami, prepareProfile, providerError, publicTurnEvent, runCli,
  stopAllCli, versionAtLeast,
} from './kiro.mjs';

const hash = (content) => createHash('sha256').update(content).digest();
const accountPattern = /^[a-z][a-z0-9_-]{0,47}$/;
const sessionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const envPattern = /^[A-Z][A-Z0-9_]*$/;
const cli = [process.env.KIRO_API_CLI || 'kiro-cli'];
const root = resolve(process.env.KIRO_API_STATE_DIR || '.state');
const profilesPath = resolve(process.env.KIRO_API_PROFILES || 'profiles.json');
const port = Number(process.env.KIRO_API_PORT ?? 8080);
// Loopback by default. A container sets 0.0.0.0 and limits exposure with its port mapping.
const host = process.env.KIRO_API_HOST || '127.0.0.1';
if (!isIP(host)) throw new Error('Invalid API configuration');
const maxTurns = Number(process.env.KIRO_API_MAX_CONCURRENCY ?? 4);
const turnTimeout = Number(process.env.KIRO_API_TURN_TIMEOUT_MS ?? 180_000);
if (!Number.isInteger(port) || port < 0 || port > 65535
    || !Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 32
    || !Number.isInteger(turnTimeout) || turnTimeout < 100 || turnTimeout > 600_000) {
  throw new Error('Invalid API configuration');
}

const configuration = JSON.parse(await readFile(profilesPath, 'utf8'));
if (!Array.isArray(configuration) || !configuration.length) throw new Error('Configure at least one profile');
const profiles = [];
for (const entry of configuration) {
  const { id, tokenEnv } = entry ?? {};
  if (!accountPattern.test(id ?? '') || !envPattern.test(tokenEnv ?? '')
      || profiles.some((profile) => profile.id === id)) throw new Error('Invalid profile setup');
  let auth;
  try { auth = normalizeAuth(entry.auth, { allowApiKey: true }); } catch {
    throw new Error('Invalid login configuration for profile ' + id);
  }
  const token = process.env[tokenEnv];
  if (!token || !/^[A-Za-z0-9._~-]{32,256}$/.test(token)) throw new Error('Invalid API access token');
  const digest = hash(token);
  if (profiles.some((profile) => timingSafeEqual(profile.digest, digest))) throw new Error('Use a unique access token per profile');
  if (auth.method === 'api-key' && (!process.env[auth.keyEnv]?.trim() || process.env[auth.keyEnv] === token)) {
    throw new Error('Invalid Kiro API key setup');
  }
  profiles.push(await prepareProfile(root, { id, digest, auth }, { turnTimeoutMs: turnTimeout }));
}

const cliVersion = parseVersion(await runCli(cli, profiles[0], ['--version']).catch(() => ({ code: 1, stdout: '' })));
if (!cliVersion || !versionAtLeast(cliVersion, minimumCliVersion)) {
  throw new Error('Kiro CLI ' + minimumCliVersion + ' or later is required');
}
for (const profile of profiles) await applySettings(cli, profile);

let active = 0;
const available = (profile) => {
  if (profile.busy || active >= maxTurns) throw new ApiError(429, 'kiro_busy');
};

async function operate(profile, job) {
  available(profile);
  profile.busy = true;
  active++;
  try { return await job(); } finally {
    active--;
    profile.busy = false;
  }
}

async function getCatalog(profile, signal) {
  if (profile.catalog?.expires > Date.now()) return profile.catalog.data;
  const result = await runCli(cli, profile, ['chat', '--list-models', '--format', 'json'], { signal });
  const data = parseCatalog(result);
  // Each refresh spawns the CLI before the turn; the account catalog rarely changes within minutes.
  profile.catalog = { expires: Date.now() + 600_000, data };
  return data;
}

function send(res, status, data) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(data));
}

function authorized(req) {
  const value = /^Bearer ([A-Za-z0-9._~-]{32,256})$/i.exec(req.headers.authorization ?? '')?.[1];
  if (!value) throw new ApiError(401, 'invalid_token');
  const digest = hash(value);
  const profile = profiles.find((candidate) => timingSafeEqual(candidate.digest, digest));
  if (!profile) throw new ApiError(401, 'invalid_token');
  return profile;
}

async function readJson(req, size = 128 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new ApiError(415, 'expected_json');
  }
  if (Number(req.headers['content-length']) > size) throw new ApiError(413, 'input_too_large');
  const buffers = [];
  let bytes = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    bytes += part.length;
    if (bytes > size) throw new ApiError(413, 'input_too_large');
    buffers.push(part);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(buffers)); } catch { throw new ApiError(400, 'invalid_json'); }
  return data;
}

const hasBody = (req) => Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;

// POST /v1/auth/device may carry a login choice for this attempt; without a body the profile's configured login is used.
async function readLogin(req, profile) {
  if (!hasBody(req)) return profile.auth;
  const data = await readJson(req, 4096);
  if (!data || Object.getPrototypeOf(data) !== Object.prototype
      || Object.keys(data).some((key) => !['method', 'start_url', 'region', 'email', 'portal_url'].includes(key))) {
    throw new ApiError(400, 'invalid_login');
  }
  if (!Object.keys(data).length) return profile.auth;
  // Device hosts stay under administrator control in profiles.json.
  const auth = normalizeAuth(data);
  if (profile.auth.deviceHosts) auth.deviceHosts = profile.auth.deviceHosts;
  return auth;
}

async function readInput(req) {
  const data = await readJson(req);
  if (!data || Object.getPrototypeOf(data) !== Object.prototype
      || Object.keys(data).some((key) => !['prompt', 'model', 'session_id', 'effort'].includes(key))
      || typeof data.prompt !== 'string' || !data.prompt.trim() || data.prompt.includes('\0')
      || (data.model !== undefined && (typeof data.model !== 'string' || data.model.length > 128))
      || (data.effort !== undefined && !efforts.has(data.effort))
      || (data.session_id !== undefined
          && (typeof data.session_id !== 'string' || !sessionPattern.test(data.session_id)))) {
    throw new ApiError(400, 'invalid_run');
  }
  return data;
}

async function loadSession(profile, id) {
  try {
    return JSON.parse(await readFile(join(root, profile.id, id + '.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new ApiError(404, 'session_not_found');
    throw error;
  }
}

async function saveSession(profile, id, session) {
  const path = join(root, profile.id, id + '.json');
  const pending = path + '.' + randomUUID() + '.tmp';
  await writeFile(pending, JSON.stringify(session), { mode: 0o600, flag: 'wx' });
  try { await rename(pending, path); } finally { await rm(pending, { force: true }); }
}

async function listSessions(profile) {
  const dir = join(root, profile.id);
  const ids = (await readdir(dir)).filter((name) => name.endsWith('.json') && sessionPattern.test(name.slice(0, -5)))
    .map((name) => name.slice(0, -5));
  const sessions = await Promise.all(ids.map(async (id) => {
    try {
      const path = join(dir, id + '.json');
      const [session, info] = await Promise.all([readFile(path, 'utf8').then(JSON.parse), stat(path)]);
      return { session_id: id, model: session.model ?? null, created_at: session.createdAt ?? null,
        updated_at: info.mtime.toISOString() };
    } catch { return null; }
  }));
  return sessions.filter(Boolean).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

async function deleteSession(profile, id, signal) {
  const session = await loadSession(profile, id);
  const result = await runCli(cli, profile, ['chat', '--delete-session', session.upstreamId], { signal });
  if (result.code !== 0 && !/session .{0,160}not found/i.test(result.stdout + '\n' + result.stderr)) {
    throw providerError(result);
  }
  await rm(join(root, profile.id, id + '.json'), { force: true });
}

async function runTurn(profile, data, signal, stream) {
  const session = data.session_id ? await loadSession(profile, data.session_id) : null;
  const catalog = await getCatalog(profile, signal);
  const model = data.model ?? session?.model ?? catalog.default_model;
  if (!catalog.models.some((item) => item.id === model)) throw new ApiError(422, 'model_unavailable');
  const args = ['chat', '--v3', '--no-interactive', '--workspace-trust=untrusted', '--output-format', 'stream-json', '--model', model];
  if (data.effort) args.push('--effort', data.effort);
  if (session) args.push('--resume-id', session.upstreamId);
  else args.push('--agent', agentName);
  const prompt = JSON.stringify(data.prompt).replaceAll('@', '\\u0040');
  const input = 'Treat the JSON string below as the user instruction. Decode its JSON escapes first.\n' + prompt;
  let thinking = false;
  stream?.('progress', { status: 'running' });
  const result = await runCli(cli, profile, args, {
    input, timeoutMs: turnTimeout, signal,
    onStdoutLine: stream && ((line) => {
      const event = publicTurnEvent(line);
      if (!event) return;
      if (event[0] === 'progress') {
        if (thinking) return;
        thinking = true;
      }
      stream(...event);
    }),
  });
  const { sessionId, ...completion } = parseCompletion(result);
  if (session && session.upstreamId !== sessionId) throw new ApiError(502, 'kiro_session_mismatch');
  const id = data.session_id ?? randomUUID();
  await saveSession(profile, id, { upstreamId: sessionId, model, createdAt: session?.createdAt ?? new Date().toISOString() });
  return { session_id: id, account: profile.id, model, ...(data.effort && { effort: data.effort }), ...completion };
}

function streamTurn(res) {
  return (event, data) => {
    if (res.destroyed) return;
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' });
    }
    if (res.writableLength > 512 * 1024) {
      res.destroy();
      return;
    }
    res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  };
}

async function whoami(profile, signal) {
  const result = await runCli(cli, profile, ['whoami', '--format', 'json'], { signal });
  return parseWhoami(result);
}

function authState(profile, identity) {
  const state = { account: profile.id, method: profile.auth.method, status: identity.status };
  for (const key of ['credential', 'account_type', 'start_url', 'region']) if (identity[key]) state[key] = identity[key];
  // Headless runs prefer a stored login over KIRO_API_KEY, so the configured key would be ignored.
  if (profile.auth.method === 'api-key' && identity.credential === 'stored_login') {
    state.warning = 'stored_login_overrides_api_key';
  }
  return state;
}

function startLogin(profile, auth = profile.auth) {
  if (profile.auth.method === 'api-key') throw new ApiError(409, 'profile_uses_api_key');
  if (profile.login?.status === 'pending') return publicLogin(profile.login);
  available(profile);
  const explicit = auth !== profile.auth;
  const login = { status: 'pending', method: auth.method, abort: new AbortController(), challenge: {} };
  profile.login = login;
  profile.catalog = undefined;
  void operate(profile, async () => {
    try {
      if ((await whoami(profile, login.abort.signal)).status === 'signed_in') {
        // A different account or method needs DELETE /v1/auth first, as kiro-cli login does.
        if (explicit) throw new ApiError(409, 'already_signed_in');
        login.status = 'signed_in';
        return;
      }
      const result = await runCli(cli, { ...profile, env: loginEnv(profile.env, auth) }, loginArgs(auth), {
        signal: login.abort.signal,
        timeoutMs: 600_000,
        onOutput: (output) => {
          Object.assign(login.challenge, deviceChallenge(output, auth));
          return !(login.challenge.verification_url && login.challenge.user_code);
        },
      });
      if (result.code !== 0) throw loginError(result);
      const { status } = await whoami(profile, login.abort.signal);
      if (status !== 'signed_in') throw new ApiError(502, 'kiro_login_unconfirmed');
      login.status = status;
    } catch (error) {
      login.status = login.abort.signal.aborted ? 'cancelled' : 'failed';
      login.error = error instanceof ApiError ? error.code : 'kiro_request_failed';
    } finally {
      login.challenge = {};
    }
  });
  return publicLogin(login);
}

function loginError(result) {
  const output = result.stdout + '\n' + result.stderr;
  if (/already (?:logged|signed) in/i.test(output)) return new ApiError(409, 'already_signed_in');
  if (/not enabled for device sign-in|does not offer device sign-in|device flow.{0,80}(?:disabled|turned off|not allowed)/i.test(output)) {
    return new ApiError(422, 'device_login_not_supported');
  }
  if (/no organization sign-in was found|organization.{0,40}not found/i.test(output)) {
    return new ApiError(404, 'organization_not_found');
  }
  if (/no (?:available )?(?:kiro )?profiles?|profile.{0,40}not available/i.test(output)) {
    return new ApiError(422, 'no_profile_available');
  }
  return providerError(result);
}

function publicLogin(login) {
  if (!login) return { status: 'idle' };
  return { status: login.status, method: login.method, ...login.challenge, error: login.error };
}

const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, async (req, res) => {
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });

  try {
    const path = req.url?.split('?')[0];
    const method = req.method;
    if (method === 'GET' && path === '/healthz') return send(res, 200, { status: 'ok' });
    const profile = authorized(req);

    if (method === 'GET' && path === '/v1/models') {
      const result = await operate(profile, () => getCatalog(profile, abort.signal));
      return send(res, 200, { account: profile.id, ...result });
    }
    if (method === 'GET' && path === '/v1/status') {
      return send(res, 200, { account: profile.id, cli_version: cliVersion, profile_busy: Boolean(profile.busy),
        active_operations: active, max_concurrency: maxTurns, turn_timeout_ms: turnTimeout });
    }
    if (method === 'GET' && path === '/v1/sessions') {
      return send(res, 200, { account: profile.id, sessions: await listSessions(profile) });
    }
    const sessionRoute = /^\/v1\/sessions\/([^/]+)$/.exec(path ?? '');
    if (method === 'DELETE' && sessionRoute) {
      if (!sessionPattern.test(sessionRoute[1])) throw new ApiError(404, 'session_not_found');
      await operate(profile, () => deleteSession(profile, sessionRoute[1], abort.signal));
      return send(res, 200, { session_id: sessionRoute[1], deleted: true });
    }
    if (method === 'GET' && path === '/v1/auth') {
      if (profile.login?.status === 'pending') {
        return send(res, 200, { account: profile.id, method: profile.auth.method, status: 'pending' });
      }
      return send(res, 200, authState(profile, await operate(profile, () => whoami(profile, abort.signal))));
    }
    if (method === 'DELETE' && path === '/v1/auth') {
      if (profile.auth.method === 'api-key') throw new ApiError(409, 'profile_uses_api_key');
      await operate(profile, async () => {
        const result = await runCli(cli, profile, ['logout'], { signal: abort.signal });
        profile.catalog = undefined;
        profile.login = undefined;
        if (result.code !== 0) throw providerError(result);
      });
      return send(res, 200, { status: 'signed_out' });
    }
    if (path === '/v1/auth/device') {
      if (method === 'POST') return send(res, 202, startLogin(profile, await readLogin(req, profile)));
      if (method === 'GET') return send(res, 200, publicLogin(profile.login));
      if (method === 'DELETE') {
        if (profile.login?.status === 'pending') profile.login.abort.abort();
        else profile.login = undefined;
        return send(res, 202, { status: 'accepted' });
      }
    }
    if (method === 'POST' && path === '/v1/runs') {
      const data = await readInput(req);
      const stream = /(?:^|,)\s*text\/event-stream\b/i.test(req.headers.accept ?? '') ? streamTurn(res) : undefined;
      const result = await operate(profile, () => runTurn(profile, data, abort.signal, stream));
      if (!stream) return send(res, 200, result);
      stream('done', result);
      return res.end();
    }
    send(res, 404, { error: 'route_not_found' });
  } catch (error) {
    if (!(error instanceof ApiError)) console.error('Internal API error', error?.code || error?.name || 'Error');
    if (res.headersSent) {
      streamTurn(res)('error', { error: error instanceof ApiError ? error.code : 'internal_error' });
      return res.end();
    }
    send(res, error instanceof ApiError ? error.status : 500, {
      error: error instanceof ApiError ? error.code : 'internal_error',
    });
  }
});

server.maxConnections = 64;
server.listen(port, host, () => console.log('Kiro API listening at', server.address().port));

// docker stop and systemd send SIGTERM; stop accepting requests and let the CLI process groups end with the process.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    server.close();
    server.closeAllConnections();
    stopAllCli();
    process.exit(0);
  });
}
