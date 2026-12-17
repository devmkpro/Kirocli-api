import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

export class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export const agentName = 'kiro-api-development';
const agent = {
  name: agentName,
  description: 'Text analysis for private software development automation',
  tools: [],
  excludedTools: ['*'],
  includeMcpJson: false,
  includePowers: false,
  includeDefaultResources: false,
  resources: [],
};

export const minimumCliVersion = '3.11.0';
export const efforts = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
// Headless V3 enables these by default; the automation agent has no tools, so keep them off.
export const headlessSettings = {
  'chat.enableKnowledge': false,
  'chat.enableCodeIntelligence': false,
  'chat.enableAutoBackground': false,
  'chat.enableWorkflows': false,
};

export async function prepareProfile(root, profile, { turnTimeoutMs = 180_000 } = {}) {
  const home = join(root, profile.id, 'home');
  const waitSeconds = String(Math.max(1, Math.ceil(turnTimeoutMs / 1000)));
  const cwd = join(root, profile.id, 'workspace');
  const env = Object.fromEntries(
    ['PATH', 'LANG', 'LC_ALL', 'SystemRoot', 'WINDIR', 'PATHEXT', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
      .filter((name) => process.env[name])
      .map((name) => [name, process.env[name]]),
  );
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'local'),
    APPDATA: join(home, 'roaming'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_RUNTIME_DIR: join(home, 'runtime'),
    TMPDIR: join(home, 'tmp'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
    AWS_EC2_METADATA_DISABLED: 'true',
    KIRO_HOME: join(home, '.kiro'),
    KIRO_LOG_LEVEL: 'error',
    KIRO_LOG_NO_COLOR: '1',
    KIRO_HEADLESS_WORKFLOW_TIMEOUT_SECS: waitSeconds,
    KIRO_HEADLESS_JOB_TIMEOUT_SECS: waitSeconds,
    KIRO_NO_PROGRAM_STATUS: '1',
    NO_COLOR: '1',
  });
  const agents = join(home, '.kiro', 'agents');
  const dirs = [agents, cwd, env.LOCALAPPDATA, env.APPDATA, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME,
    env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.XDG_RUNTIME_DIR, env.TMPDIR];
  await Promise.all(dirs.map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })));
  await writeFile(join(agents, agentName + '.json'), JSON.stringify(agent), { mode: 0o600 });
  if (profile.auth.method === 'api-key') env.KIRO_API_KEY = process.env[profile.auth.keyEnv];
  return { ...profile, cwd, env };
}

const running = new Set();

// Kills every CLI process group still running; used on shutdown because detached groups outlive the API.
export function stopAllCli() {
  for (const child of running) {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {}
  }
}

export async function runCli(command, profile, args, { input, timeoutMs = 20_000, signal, onOutput, onStdoutLine } = {}) {
  if (signal?.aborted) throw new ApiError(499, 'client_disconnected');
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(command[0], [...command.slice(1), ...args], {
      cwd: profile.cwd,
      env: profile.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: group,
      windowsHide: true,
      shell: false,
    });
    running.add(child);
    let failure;
    let bytes = 0;
    const output = { stdout: [], stderr: [] };
    const decoder = onStdoutLine && new StringDecoder('utf8');
    let pendingLine = '';

    function stop(error) {
      if (failure) return;
      failure = error;
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    }

    const abort = () => stop(new ApiError(499, 'client_disconnected'));
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop(new ApiError(504, 'kiro_timeout')), timeoutMs);
    for (const name of Object.keys(output)) {
      child[name].on('data', (chunk) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) {
          stop(new ApiError(502, 'kiro_output_limit'));
          return;
        }
        output[name].push(chunk);
        if (onOutput && onOutput(stripVTControlCharacters(Buffer.concat(output[name]).toString('utf8'))) === false) {
          onOutput = undefined;
        }
        if (decoder && name === 'stdout') {
          const lines = (pendingLine + decoder.write(chunk)).split('\n');
          pendingLine = lines.pop();
          for (const line of lines) onStdoutLine(line);
        }
      });
    }
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.once('error', () => stop(new ApiError(503, 'kiro_cli_unavailable')));
    child.once('close', (code) => {
      running.delete(child);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else resolve({
        code,
        stdout: Buffer.concat(output.stdout).toString('utf8'),
        stderr: Buffer.concat(output.stderr).toString('utf8'),
      });
    });
  });
}

export const loginMethods = new Set(['builder-id', 'google', 'github', 'identity-center', 'kiro-sso', 'external-idp']);
const regionPattern = /^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/;
const hostPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const emailPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
// Hosts that may show a device-login page: AWS, Kiro, the social providers and the common external identity providers.
const deviceHostPattern = /(?:^|\.)(?:signin\.aws|aws\.amazon\.com|awsapps\.com|amazonaws\.com|amazonaws-us-gov\.com|kiro\.dev|github\.com|google\.com|microsoft\.com|microsoftonline\.com|microsoftonline\.us|okta\.com|oktapreview\.com|okta-emea\.com|okta-gov\.com|onelogin\.com|pingone\.com|pingidentity\.com|auth0\.com)$/;

function httpsUrl(value, { allowPath = true } = {}) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let url;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : 'https://' + value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search
      || (url.hash && url.hash !== '#' && url.hash !== '#/') || (!allowPath && url.pathname !== '/')) return null;
  url.hash = '';
  return url;
}

// Validates one login choice. Accepts camelCase (profiles.json) and snake_case (request body) keys.
export function normalizeAuth(input, { allowApiKey = false } = {}) {
  const invalid = () => new ApiError(400, 'invalid_login');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const get = (camel, snake) => input[camel] ?? input[snake];
  const method = input.method;
  if (method === 'api-key') {
    if (!allowApiKey || !/^[A-Z][A-Z0-9_]*$/.test(input.keyEnv ?? '')) throw invalid();
    return { method, keyEnv: input.keyEnv };
  }
  if (!loginMethods.has(method)) throw invalid();
  const auth = { method };
  const region = get('region', 'region');
  if (region !== undefined && (typeof region !== 'string' || !regionPattern.test(region))) throw invalid();
  if (method === 'identity-center') {
    // Any IAM Identity Center start URL, including a custom alias (https://<alias>.awsapps.com/start) or GovCloud.
    const start = httpsUrl(get('startUrl', 'start_url'));
    if (!start || !region) throw invalid();
    Object.assign(auth, { startUrl: start.href, region });
  } else if (method === 'kiro-sso') {
    const start = httpsUrl(get('startUrl', 'start_url'));
    if (!start || !/^kiro\.dev$/.test(start.hostname) || !/^\/start\/K-[a-z0-9_-]+\/?$/i.test(start.pathname)) {
      throw invalid();
    }
    auth.startUrl = start.href;
  } else if (method === 'external-idp') {
    const email = get('email', 'email');
    if (typeof email !== 'string' || !emailPattern.test(email)) throw invalid();
    auth.email = email;
    if (region) auth.region = region;
  } else if (region !== undefined) {
    throw invalid();
  }
  const portal = get('portalUrl', 'portal_url');
  if (portal !== undefined) {
    const url = httpsUrl(portal);
    if (!url || !['external-idp', 'kiro-sso'].includes(method)) throw invalid();
    auth.portalUrl = url.href;
  }
  const hosts = get('deviceHosts', 'device_hosts');
  if (hosts !== undefined) {
    if (!Array.isArray(hosts) || hosts.length > 8 || hosts.some((host) => typeof host !== 'string' || !hostPattern.test(host))) {
      throw invalid();
    }
    auth.deviceHosts = hosts.map((host) => host.toLowerCase());
  }
  return auth;
}

export function loginEnv(env, auth) {
  return auth.portalUrl ? { ...env, KIRO_AUTH_PORTAL_URL: auth.portalUrl } : env;
}

export function loginArgs(auth) {
  const args = ['login', '--use-device-flow'];
  if (auth.method === 'identity-center') {
    return [...args, '--license', 'pro', '--identity-provider', auth.startUrl, '--region', auth.region];
  }
  if (auth.method === 'kiro-sso') return [...args, '--identity-provider', auth.startUrl];
  if (auth.method === 'external-idp') {
    return [...args, '--identity-provider', auth.email, ...(auth.region ? ['--region', auth.region] : [])];
  }
  return auth.method === 'builder-id' ? [...args, '--license', 'free'] : [...args, '--social', auth.method];
}

export function deviceChallenge(output, auth = {}) {
  const extra = new Set([...(auth.deviceHosts ?? []), auth.portalUrl && new URL(auth.portalUrl).hostname].filter(Boolean));
  const urls = [];
  for (const match of output.matchAll(/https:\/\/[^\s<>"']+/gi)) {
    try {
      const url = new URL(match[0].replace(/[).,;]+$/, ''));
      if (!(deviceHostPattern.test(url.hostname) || extra.has(url.hostname))
          || url.username || url.password || url.port) continue;
      urls.push({ url, named: /open this url:\s*$/i.test(output.slice(Math.max(0, match.index - 50), match.index)) });
    } catch {}
  }
  // Identity providers such as Entra ID print codes without a dash; skip plain words caught by the /i flag.
  const code = [...output.matchAll(/(?:user code|one-time code|verification code|device code|confirm the following code|enter (?:the|this) code|code:)\s*[:\n ]*([A-Z0-9]{4}-[A-Z0-9]{4}|[A-Z0-9]{6,12})\b/gi)]
    .map((match) => match[1]).find((value) => value.includes('-') || value === value.toUpperCase());
  const verification = (urls.find(({ url }) => url.searchParams.has('user_code') || url.searchParams.has('userCode'))
    ?? urls.find(({ named }) => named)
    ?? urls.find(({ url }) => /device|activate|login|authorize|verify/i.test(url.pathname + url.hash)))?.url;
  if (!verification) return {};
  return {
    verification_url: verification.href,
    user_code: code ?? verification.searchParams.get('user_code') ?? verification.searchParams.get('userCode') ?? undefined,
  };
}

export async function applySettings(command, profile) {
  for (const [key, value] of Object.entries(headlessSettings)) {
    const result = await runCli(command, profile, ['settings', key, String(value)]);
    if (result.code !== 0) throw new Error('Unable to apply Kiro CLI settings');
  }
}

export function parseVersion(result) {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(result.stdout);
  return result.code === 0 && match ? match.slice(1).join('.') : null;
}

export function versionAtLeast(version, minimum) {
  const a = version.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

export function parseWhoami(result) {
  let info;
  try { info = JSON.parse(result.stdout.trim().split(/\r?\n/, 1)[0]); } catch {}
  if (info && typeof info === 'object' && !Array.isArray(info)) {
    if (info.account === null) return { status: 'signed_out' };
    const type = info.accountType ?? info.authType;
    if (typeof type === 'string' && type) {
      const identity = { status: 'signed_in', credential: /api.?key/i.test(type) ? 'api_key' : 'stored_login' };
      if (/^[A-Za-z0-9_-]{1,64}$/.test(type)) identity.account_type = type;
      const start = httpsUrl(info.startUrl);
      if (start) identity.start_url = start.href;
      if (typeof info.region === 'string' && regionPattern.test(info.region)) identity.region = info.region;
      return identity;
    }
  }
  const output = stripVTControlCharacters(result.stdout + '\n' + result.stderr);
  if (/not logged in|not authenticated|not signed in|please (?:log|sign) in/i.test(output)) return { status: 'signed_out' };
  if (result.code === 0 && /using (?:an? )?api key/i.test(output)) return { status: 'signed_in', credential: 'api_key' };
  if (result.code === 0 && /logged in (?:with|as|using)|authenticated/i.test(output)) {
    return { status: 'signed_in', credential: 'stored_login' };
  }
  if (result.code !== 0) throw providerError(result);
  return { status: 'unknown' };
}

export function providerError(result, events = []) {
  // Exit code 4: the named agent (or mode) is unavailable on the selected engine.
  if (result.code === 4) return new ApiError(502, 'kiro_agent_unavailable');
  const error = events.find((event) => event.type === 'runError')?.data;
  const message = stripVTControlCharacters([error?.errorType, error?.retryErrorType, error?.message, result.stderr].join(' '));
  if (/(?:does not|doesn't|did not) fit (?:in(?:to)? )?(?:the )?(?:model'?s? )?context window|exceeds? (?:the )?(?:model'?s? )?context window|context window.{0,40}exceeded/i.test(message)) {
    return new ApiError(413, 'prompt_too_large');
  }
  if (/throttl|too many requests|rate.limit|quota.exceeded|usage.limit|out of credits|credit.balance|insufficient.credits/i.test(message)) {
    return new ApiError(429, 'kiro_limit_reached');
  }
  if (/not (?:logged in|authenticated)|authentication required|requires authentication|expired.*(?:token|session)|unauthorized|please (?:log|sign) in|kiro-cli login/i.test(message)) {
    return new ApiError(409, 'kiro_login_required');
  }
  if (/(?:model.{0,100}(?:unavailable|not available|invalid|not supported|cannot be set)|(?:unable|failed) to set.{0,30}model)/i.test(message)) {
    return new ApiError(422, 'model_unavailable');
  }
  return new ApiError(502, 'kiro_request_failed');
}

export function parseCatalog(result) {
  if (result.code !== 0) throw providerError(result);
  let raw;
  try {
    raw = JSON.parse(result.stdout.trim());
  } catch {
    throw providerError(result);
  }
  const candidates = Array.isArray(raw) ? raw : raw?.models;
  const models = new Map();
  for (const item of Array.isArray(candidates) ? candidates : []) {
    const id = item?.model_id ?? item?.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(id)) continue;
    models.set(id, {
      id,
      name: item.model_name ?? item.name ?? id,
      context_window_tokens: item.context_window_tokens ?? null,
      rate_multiplier: item.rate_multiplier ?? null,
    });
  }
  if (!models.size) throw new ApiError(502, 'kiro_catalog_empty');
  const defaultId = raw.default_model;
  return { default_model: models.has(defaultId) ? defaultId : null, models: [...models.values()] };
}

export function parseCompletion(result) {
  const events = result.stdout.split(/\r?\n/).filter((line) => line.trim()).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const finished = events.at(-1);
  if ((typeof finished?.type === 'string' && /interrupt/i.test(finished.type))
      || (finished?.type === 'runFinished' && /interrupt|cancel/i.test(finished.data?.status ?? ''))) {
    throw new ApiError(502, 'kiro_interrupted');
  }
  if (result.code !== 0 || events.some((event) => event.type === 'runError')
      || /(?:failed|unable) to set (?:the |requested )?model|model.{0,100}(?:unavailable|not available)/i.test(result.stderr)
      || finished?.type !== 'runFinished' || !['ok', 'success', 'completed'].includes(finished.data?.status)) {
    throw providerError(result, events);
  }
  const { sessionId, finalText, finalTextTruncated, stopReason } = finished.data;
  if (typeof sessionId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(sessionId)
      || (finalText != null && typeof finalText !== 'string')) {
    throw new ApiError(502, 'kiro_invalid_response');
  }
  return { sessionId, text: finalText ?? '', truncated: finalTextTruncated === true, stop_reason: stopReason ?? null };
}

export function publicTurnEvent(line) {
  let event;
  try { event = JSON.parse(line); } catch { return null; }
  if (event?.type !== 'sessionUpdate') return null;
  const update = event.data?.update;
  if (update?.sessionUpdate === 'agent_thought_chunk') return ['progress', { status: 'thinking' }];
  if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text'
      && typeof update.content.text === 'string' && update.content.text.length) {
    return ['text_delta', { text: update.content.text }];
  }
  return null;
}
