import { Agent } from 'undici';
import { getSharePointCookies } from './auth.js';
import { logger } from '../utils/logger.js';

const ACCEPT_HEADER = 'application/json;odata=nometadata';
const ACCEPT_VERBOSE = 'application/json;odata=verbose';
const CONTENT_TYPE_VERBOSE = 'application/json;odata=verbose';

// Only these domain get cert validation skipped — public sharepoint.com stays validated.
const INTERNAL_HOST_SUFFIXES: string[] = [];

const insecureDispatcher = new Agent({ connect: { rejectUnauthorized: false } });

function isInternalHost(hostname: string): boolean {
  return INTERNAL_HOST_SUFFIXES.some(suffix => hostname.endsWith(suffix));
}

export function fetchOptionsFor(url: string): { dispatcher?: Agent } {
  try {
    return isInternalHost(new URL(url).hostname) ? { dispatcher: insecureDispatcher } : {};
  } catch {
    return {};
  }
}

export class SharePointHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function safeDetail(message: string): string {
  return message
    .replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/\b(?:FedAuth|rtFa|Cookie|Authorization|X-RequestDigest|FormDigestValue)["']?\s*[:=].*/gis, '[redacted]')
    .replace(/\s+/g, ' ')
    .slice(0, 512);
}

function httpErrorDetail(text: string, statusText: string): string {
  const body = text.trim();
  if (body.startsWith('{')) {
    try {
      const json = JSON.parse(body) as { error?: { message?: string | { value?: string } } };
      const message = json.error?.message;
      const value = typeof message === 'string' ? message : message?.value;
      if (typeof value === 'string') return safeDetail(value);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return safeDetail(statusText);
  }
  return safeDetail(body && !body.startsWith('<') ? body : statusText);
}

// Node fetch wraps the useful network error in cause, sometimes with one error per address.
function describeFetchFailure(error: unknown): string {
  const details = new Set<string>();
  const seen = new Set<unknown>();
  function visit(err: unknown): void {
    if (err == null || seen.has(err) || seen.size >= 8) return;
    seen.add(err);
    if (typeof err === 'string') details.add(safeDetail(err));
    if (typeof err !== 'object') return;

    const code = 'code' in err && typeof err.code === 'string' ? err.code : '';
    const message = 'message' in err && typeof err.message === 'string' ? err.message : '';
    const detail = [code, message].filter(Boolean).join(': ');
    if (detail) details.add(safeDetail(detail));
    if ('cause' in err) visit(err.cause);
    if (err instanceof AggregateError) err.errors.slice(0, 8).forEach(visit);
  }
  visit(error);
  return [...details].join(' -> ') || 'Unknown transport error';
}

async function postJson<T>(url: string, cookies: string, payload?: { digest: string; body: unknown }): Promise<T> {
  const { origin, pathname } = new URL(url);
  const endpoint = `${origin}${pathname}`;
  const headers: Record<string, string> = { Cookie: cookies, Accept: ACCEPT_VERBOSE };
  if (payload) {
    headers['Content-Type'] = CONTENT_TYPE_VERBOSE;
    headers['X-RequestDigest'] = payload.digest;
  }
  const body = payload ? JSON.stringify(payload.body) : undefined;
  logger.info(payload ? 'SP REST POST' : 'SP REST POST contextinfo', { url: endpoint });

  let res: Response | undefined;
  let text: string;
  try {
    res = await fetch(url, { method: 'POST', headers, body, ...fetchOptionsFor(url) });
    text = await res.text();
  } catch (cause) {
    const stage = res ? `HTTP ${res.status}, reading response` : 'no HTTP response';
    throw new Error(`SP REST POST ${endpoint} failed (${stage}): ${describeFetchFailure(cause)}`, { cause });
  }

  if (!res.ok) {
    const detail = httpErrorDetail(text, res.statusText);
    const message = `SP REST POST ${endpoint} failed (HTTP ${res.status})`;
    throw new SharePointHttpError(res.status, detail ? `${message}: ${detail}` : message);
  }
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch (cause) {
    throw new Error(`SP REST POST ${endpoint} returned invalid JSON (HTTP ${res.status})`, { cause });
  }
}

// ── Form digest cache ──

interface DigestEntry {
  digest: string;
  expiresAt: number;
}

const digestCache = new Map<string, DigestEntry>();

/** Get a form digest for SharePoint POST operations (cached ~30 min). */
export async function getFormDigest(siteUrl: string): Promise<string> {
  const key = siteUrl.replace(/\/$/, '');
  const cached = digestCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.digest;

  const cookies = await getSharePointCookies(siteUrl);
  const url = `${key}/_api/contextinfo`;

  const json = await postJson<{
    d?: { GetContextWebInformation?: { FormDigestValue?: string; FormDigestTimeoutSeconds?: number } };
  }>(url, cookies);
  const info = json.d?.GetContextWebInformation;
  const digest = info?.FormDigestValue;
  if (!digest) throw new Error('No FormDigestValue in contextinfo response');

  const timeout = (info?.FormDigestTimeoutSeconds || 1800) * 1000;
  digestCache.set(key, { digest, expiresAt: Date.now() + timeout - 60_000 });
  return digest;
}

// ── GET ──

/** GET a SharePoint REST API endpoint and return parsed JSON. */
export async function get<T = unknown>(siteUrl: string, apiPath: string): Promise<T> {
  const cookies = await getSharePointCookies(siteUrl);
  const url = `${siteUrl.replace(/\/$/, '')}/_api/${apiPath.replace(/^\//, '')}`;

  logger.info('SP REST GET', { url });
  const res = await fetch(url, {
    headers: {
      Cookie: cookies,
      Accept: ACCEPT_HEADER,
    },
    ...fetchOptionsFor(url),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`SP REST GET ${url} failed (${res.status}): ${body}`);
  }
  return (await res.json()) as T;
}

// ── POST ──

/** POST to a SharePoint REST API endpoint (odata=verbose). */
export async function post<T = unknown>(siteUrl: string, apiPath: string, body: unknown): Promise<T> {
  const cookies = await getSharePointCookies(siteUrl);
  const digest = await getFormDigest(siteUrl);
  const url = `${siteUrl.replace(/\/$/, '')}/_api/${apiPath.replace(/^\//, '')}`;

  return postJson<T>(url, cookies, { digest, body });
}

/** POST with X-HTTP-Method: MERGE for updating existing items. */
export async function postMerge(siteUrl: string, apiPath: string, body: unknown): Promise<void> {
  const cookies = await getSharePointCookies(siteUrl);
  const digest = await getFormDigest(siteUrl);
  const url = `${siteUrl.replace(/\/$/, '')}/_api/${apiPath.replace(/^\//, '')}`;

  logger.info('SP REST MERGE', { url });
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Cookie: cookies,
      Accept: ACCEPT_VERBOSE,
      'Content-Type': CONTENT_TYPE_VERBOSE,
      'X-RequestDigest': digest,
      'X-HTTP-Method': 'MERGE',
      'IF-MATCH': '*',
    },
    body: JSON.stringify(body),
    ...fetchOptionsFor(url),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`SP REST MERGE ${url} failed (${res.status}): ${text}`);
  }
}

// ── Binary file operations ──

/** Download a file as a binary Buffer by absolute or server-relative URL. */
export async function downloadFileBuffer(siteUrl: string, fileUrl: string): Promise<Buffer> {
  const cookies = await getSharePointCookies(siteUrl);
  const absoluteUrl = fileUrl.startsWith('http')
    ? fileUrl
    : `${new URL(siteUrl).origin}${fileUrl}`;

  logger.info('SP REST download file', { url: absoluteUrl });
  const res = await fetch(absoluteUrl, {
    headers: { Cookie: cookies },
    ...fetchOptionsFor(absoluteUrl),
  });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}): ${absoluteUrl}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Upload a binary file to a SharePoint folder. Returns the server-relative URL. */
export async function uploadFileBuffer(
  siteUrl: string,
  folderServerRelativeUrl: string,
  filename: string,
  buffer: Buffer,
): Promise<string> {
  const cookies = await getSharePointCookies(siteUrl);
  const digest = await getFormDigest(siteUrl);
  const encodedFolder = encodeURIComponent(folderServerRelativeUrl).replace(/%2F/g, '/');
  const encodedFilename = encodeURIComponent(filename);
  const url = `${siteUrl.replace(/\/$/, '')}/_api/web/GetFolderByServerRelativeUrl('${encodedFolder}')/Files/add(url='${encodedFilename}',overwrite=true)`;

  logger.info('SP REST upload file', { url, size: buffer.length });
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Cookie: cookies,
      'X-RequestDigest': digest,
      Accept: ACCEPT_VERBOSE,
    },
    body: new Uint8Array(buffer),
    ...fetchOptionsFor(url),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Upload failed (${res.status}): ${text}`);
  }
  const json = await res.json() as { d?: { ServerRelativeUrl?: string }; ServerRelativeUrl?: string };
  const serverRelUrl = json.d?.ServerRelativeUrl ?? json.ServerRelativeUrl;
  if (!serverRelUrl) {
    logger.warn('uploadFileBuffer: response missing ServerRelativeUrl', { folder: folderServerRelativeUrl, filename });
    throw new Error(`Upload succeeded but response missing ServerRelativeUrl for ${filename}`);
  }
  return serverRelUrl;
}

// ── Text file operations ──

/** GET a file's text content by server-relative URL. */
export async function getFile(siteUrl: string, serverRelativeUrl: string): Promise<string> {
  const cookies = await getSharePointCookies(siteUrl);
  const encodedPath = encodeURIComponent(serverRelativeUrl).replace(/%2F/g, '/');
  const url = `${siteUrl.replace(/\/$/, '')}/_api/web/getfilebyserverrelativeurl('${encodedPath}')/$value`;

  logger.info('SP REST GET file', { url });
  const res = await fetch(url, {
    headers: {
      Cookie: cookies,
    },
    ...fetchOptionsFor(url),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`SP REST GET file ${url} failed (${res.status}): ${body}`);
  }
  return await res.text();
}
