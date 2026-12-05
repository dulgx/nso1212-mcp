// Thin PxWeb v1 client for data.1212.mn (National Statistics Office of Mongolia).
// API shape: GET  {base}/{lang}/NSO/{folder...}/{file}.px  -> table metadata
//            POST same URL with {query, response:{format:"json"}} -> data
//            GET  {base}/{lang}/NSO/?query=...  -> keyword search

export type Lang = "mn" | "en";

export interface PxVariable {
  code: string;
  text: string;
  values: string[];
  valueTexts: string[];
  time?: boolean;
  elimination?: boolean;
}

export interface PxMeta {
  title: string;
  variables: PxVariable[];
}

export interface PxDataResponse {
  columns: { code: string; text: string; type: string }[];
  data: { key: string[]; values: string[] }[];
  comments?: unknown[];
  metadata?: { updated?: string; label?: string; source?: string }[];
}

export interface ClientOptions {
  baseUrl?: string;
  db?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  fetchImpl?: typeof fetch;
}

export class NsoError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

const stripBom = (s: string) => s.replace(/^﻿/, "");

export class NsoClient {
  private base: string;
  private db: string;
  private minInterval: number;
  private timeout: number;
  private ttl: number;
  private fetchImpl: typeof fetch;
  private lastRequest = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private cache = new Map<string, { at: number; value: unknown }>();
  private cookies = new Map<Lang, string | null>();

  constructor(opts: ClientOptions = {}) {
    this.base = (opts.baseUrl ?? process.env.NSO_BASE_URL ?? "https://data.1212.mn/api/v1").replace(/\/+$/, "");
    this.db = opts.db ?? "NSO";
    // NSO's service policy is per IP; one request per second keeps us polite.
    this.minInterval = opts.minIntervalMs ?? 1000;
    this.timeout = opts.timeoutMs ?? 30_000;
    this.ttl = opts.cacheTtlMs ?? 6 * 60 * 60 * 1000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  url(lang: Lang, segments: string[] = []): string {
    const segs = segments.flatMap((s) => s.split("/")).filter(Boolean).map(encodeURIComponent);
    return [this.base, lang, this.db, ...segs].join("/");
  }

  // Serialise requests and enforce the minimum interval between them.
  private schedule<T>(fn: () => Promise<T>): Promise<T> {
    const run = async () => {
      const wait = this.lastRequest + this.minInterval - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.lastRequest = Date.now();
      return fn();
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    return this.schedule(async () => {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.timeout);
        try {
          const res = await this.fetchImpl(url, {
            ...init,
            signal: ctrl.signal,
            headers: { "User-Agent": "nso1212-mcp/0.1", Accept: "application/json", ...(init.headers ?? {}) },
          });
          if (res.status === 429 || res.status >= 500) {
            lastErr = new NsoError(`HTTP ${res.status} from ${url}`, res.status);
            await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
            continue;
          }
          return res;
        } catch (e) {
          lastErr = e;
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        } finally {
          clearTimeout(timer);
        }
      }
      throw lastErr instanceof Error ? lastErr : new NsoError(String(lastErr));
    });
  }

  private async getJson<T>(url: string, useCache = true): Promise<T> {
    const hit = this.cache.get(url);
    if (useCache && hit && Date.now() - hit.at < this.ttl) return hit.value as T;
    const res = await this.request(url);
    const body = stripBom(await res.text());
    if (!res.ok) throw new NsoError(`HTTP ${res.status}: ${body.slice(0, 200)}`, res.status);
    let value: T;
    try {
      value = JSON.parse(body) as T;
    } catch {
      throw new NsoError(`Invalid JSON from ${url}`);
    }
    if (useCache) this.cache.set(url, { at: Date.now(), value });
    // PxWeb may set an rxid session cookie that POSTs expect.
    const lang = (url.match(/\/(mn|en)\//)?.[1] ?? "en") as Lang;
    const setCookie = res.headers.get("set-cookie");
    const rx = setCookie?.match(/rxid=[^;]+/)?.[0];
    if (rx) this.cookies.set(lang, rx);
    return value;
  }

  list(lang: Lang, path: string[] = []) {
    return this.getJson<{ id: string; type: string; text: string; updated?: string }[]>(this.url(lang, path));
  }

  search(lang: Lang, query: string) {
    const u = `${this.url(lang)}/?query=${encodeURIComponent(query)}`;
    return this.getJson<{ id: string; path: string; title: string; score?: number; published?: string }[]>(u);
  }

  async meta(lang: Lang, path: string, file: string): Promise<PxMeta> {
    const urls = this.fileUrls(lang, path, file);
    let err: unknown;
    for (const u of urls) {
      try {
        return await this.getJson<PxMeta>(u);
      } catch (e) {
        err = e;
      }
    }
    throw err;
  }

  async data(lang: Lang, path: string, file: string, body: unknown): Promise<PxDataResponse> {
    const key = `POST ${this.url(lang, [path, file])} ${JSON.stringify(body)}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttl) return hit.value as PxDataResponse;
    const cookie = this.cookies.get(lang);
    let err: unknown;
    for (const u of this.fileUrls(lang, path, file)) {
      const res = await this.request(u, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify(body),
      });
      const text = stripBom(await res.text());
      if (!res.ok) {
        err = new NsoError(`PxWeb rejected query (HTTP ${res.status}): ${text.slice(0, 300)}`, res.status);
        continue;
      }
      const value = JSON.parse(text) as PxDataResponse;
      this.cache.set(key, { at: Date.now(), value });
      return value;
    }
    this.cookies.delete(lang);
    throw err;
  }

  // Some PxWeb deployments accept the table with or without ".px".
  private fileUrls(lang: Lang, path: string, file: string) {
    const u = this.url(lang, [path, file]);
    return [...new Set([u, u.replace(/\.px$/, "")])];
  }
}
