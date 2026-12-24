/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Protocol} from '../third_party/browser.js';
import {zod} from '../third_party/index.js';

const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_BODY_BYTES = 1048576;
const BODYLESS_STATUSES = new Set([204, 205, 304]);
const FORBIDDEN_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'cookie',
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'trailer',
  'upgrade',
]);

const matchSchema = zod
  .object({
    url: zod.string().superRefine((value, ctx) => {
      try {
        const url = new URL(value);
        const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
        if (
          !authority ||
          !['http:', 'https:'].includes(url.protocol) ||
          authority.includes('@') ||
          url.username ||
          url.password ||
          value.includes('#') ||
          value.includes('*') ||
          /[\r\n\0]/.test(value)
        ) {
          ctx.addIssue({
            code: 'custom',
            message:
              'Expected an absolute HTTP(S) URL without credentials, fragment or wildcard',
          });
        }
      } catch {
        ctx.addIssue({code: 'custom', message: 'Invalid absolute HTTP(S) URL'});
      }
    }),
    urlMatch: zod.enum(['exact', 'prefix']).default('exact'),
    method: zod
      .string()
      .regex(HTTP_TOKEN)
      .transform(value => value.toUpperCase())
      .optional(),
    resourceType: zod.enum(['fetch', 'xhr', 'both']).default('both'),
  })
  .strict()
  .superRefine((match, ctx) => {
    if (
      match.urlMatch === 'prefix' &&
      !/^https?:\/\/[^/?#]+\//i.test(match.url)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'Prefix URL requires an explicit path',
      });
    }
  })
  .transform(match => ({...match, url: new URL(match.url).href}));

const headersSchema = zod
  .record(zod.string().regex(HTTP_TOKEN), zod.string().regex(/^[^\r\n\0]*$/))
  .superRefine((headers, ctx) => {
    const names = new Set<string>();
    for (const name of Object.keys(headers)) {
      const normalizedName = name.toLowerCase();
      if (names.has(normalizedName)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'Duplicate header after case normalization',
        });
      }
      if (FORBIDDEN_HEADERS.has(normalizedName)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'Header is controlled by the browser or override module',
        });
      }
      names.add(normalizedName);
    }
  })
  .transform(headers =>
    Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name.toLowerCase(),
        value,
      ]),
    ),
  );

const fulfillSchema = zod
  .object({
    type: zod.literal('fulfill'),
    status: zod.number().int().min(200).max(599).default(200),
    headers: headersSchema.default({}),
    body: zod.string().default(''),
    bodyEncoding: zod.enum(['utf8', 'base64']).default('utf8'),
  })
  .strict()
  .superRefine((action, ctx) => {
    const bytes = Buffer.from(action.body, action.bodyEncoding);
    if (
      action.bodyEncoding === 'base64' &&
      bytes.toString('base64') !== action.body
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['body'],
        message: 'Expected canonical base64',
      });
    }
    if (bytes.length > MAX_BODY_BYTES) {
      ctx.addIssue({
        code: 'custom',
        path: ['body'],
        message: 'Body exceeds 1 MiB decoded bytes',
      });
    }
    if (BODYLESS_STATUSES.has(action.status) && bytes.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['body'],
        message: 'This status requires an empty body',
      });
    }
  });

export interface NetworkOverrideInput {
  match: {
    url: string;
    urlMatch?: 'exact' | 'prefix';
    method?: string;
    resourceType?: 'fetch' | 'xhr' | 'both';
  };
  action:
    | {
        type: 'fulfill';
        status?: number;
        headers?: Record<string, string>;
        body?: string;
        bodyEncoding?: 'utf8' | 'base64';
      }
    | {
        type: 'fail';
        errorReason?:
          | 'Failed'
          | 'Aborted'
          | 'TimedOut'
          | 'ConnectionRefused'
          | 'InternetDisconnected';
      }
    | {type: 'continue'};
  priority?: number;
  delayMs?: number;
}

export interface NormalizedNetworkOverride {
  match: {
    url: string;
    urlMatch: 'exact' | 'prefix';
    method?: string;
    resourceType: 'fetch' | 'xhr' | 'both';
  };
  action:
    | {
        type: 'fulfill';
        status: number;
        headers: Record<string, string>;
        body: string;
        bodyEncoding: 'utf8' | 'base64';
      }
    | {
        type: 'fail';
        errorReason:
          | 'Failed'
          | 'Aborted'
          | 'TimedOut'
          | 'ConnectionRefused'
          | 'InternetDisconnected';
      }
    | {type: 'continue'};
  priority: number;
  delayMs: number;
}

export const networkOverrideSchema: zod.ZodObject<
  {
    match: zod.ZodType<
      NormalizedNetworkOverride['match'],
      NetworkOverrideInput['match']
    >;
    action: zod.ZodType<
      NormalizedNetworkOverride['action'],
      NetworkOverrideInput['action']
    >;
    priority: zod.ZodDefault<zod.ZodNumber>;
    delayMs: zod.ZodDefault<zod.ZodNumber>;
  },
  zod.core.$strict
> = zod
  .object({
    match: matchSchema,
    action: zod.discriminatedUnion('type', [
      fulfillSchema,
      zod
        .object({
          type: zod.literal('fail'),
          errorReason: zod
            .enum([
              'Failed',
              'Aborted',
              'TimedOut',
              'ConnectionRefused',
              'InternetDisconnected',
            ])
            .default('Failed'),
        })
        .strict(),
      zod.object({type: zod.literal('continue')}).strict(),
    ]),
    priority: zod.number().int().min(-1000).max(1000).default(0),
    delayMs: zod.number().int().min(0).max(60000).default(0),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (
      rule.match.method === 'HEAD' &&
      rule.action.type === 'fulfill' &&
      rule.action.body.length > 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['action', 'body'],
        message: 'HEAD requires an empty body',
      });
    }
  });

export function normalizeNetworkOverride(
  input: NetworkOverrideInput,
): NormalizedNetworkOverride {
  return networkOverrideSchema.parse(input);
}

export function matchesNetworkOverride(
  rule: NormalizedNetworkOverride,
  request: Protocol.Fetch.RequestPausedEvent,
): boolean {
  const {match} = rule;
  if (
    (request.resourceType !== 'Fetch' && request.resourceType !== 'XHR') ||
    (match.resourceType === 'fetch' && request.resourceType !== 'Fetch') ||
    (match.resourceType === 'xhr' && request.resourceType !== 'XHR') ||
    (match.method !== undefined &&
      match.method !== request.request.method.toUpperCase())
  ) {
    return false;
  }
  let requestUrl: URL;
  try {
    requestUrl = new URL(request.request.url);
  } catch {
    return false;
  }
  if (requestUrl.protocol !== 'http:' && requestUrl.protocol !== 'https:') {
    return false;
  }
  requestUrl.hash = '';
  if (match.urlMatch === 'exact') {
    return requestUrl.href === match.url;
  }
  const prefix = new URL(match.url);
  return (
    requestUrl.origin === prefix.origin &&
    (requestUrl.pathname + requestUrl.search).startsWith(
      prefix.pathname + prefix.search,
    )
  );
}

export function buildFulfillResponse(
  rule: NormalizedNetworkOverride,
  requestMethod: string,
): Omit<Protocol.Fetch.FulfillRequestRequest, 'requestId'> {
  const {action} = rule;
  if (action.type !== 'fulfill') {
    throw new Error('Only fulfill rules produce response payloads');
  }
  const headers = {...action.headers};
  headers['content-type'] ??= 'application/json; charset=utf-8';
  headers['cache-control'] ??= 'no-store';
  const payload: Omit<Protocol.Fetch.FulfillRequestRequest, 'requestId'> = {
    responseCode: action.status,
    responseHeaders: [],
  };
  if (
    requestMethod.toUpperCase() !== 'HEAD' &&
    !BODYLESS_STATUSES.has(action.status)
  ) {
    const bytes = Buffer.from(action.body, action.bodyEncoding);
    headers['content-length'] = String(bytes.length);
    payload.body = bytes.toString('base64');
  }
  payload.responseHeaders = Object.entries(headers).map(([name, value]) => ({
    name,
    value,
  }));
  return payload;
}

export type OverrideInterceptionState =
  'inactive' | 'active' | 'stopping' | 'cleanup_failed';

export type NetworkOverrideMeasurementState = 'active' | 'inactive' | 'unknown';

export function networkOverrideMeasurementWarning(
  state: NetworkOverrideMeasurementState,
): string | undefined {
  if (state === 'active') {
    return (
      'Network overrides are active for this page and may affect measurements. ' +
      'These results may not represent normal production loading.'
    );
  }
  if (state === 'unknown') {
    return (
      'Network overrides state for this page is unknown. ' +
      'These measurements may be affected by interception or incomplete cleanup.'
    );
  }
  return undefined;
}

type OverrideActionSummary =
  | (Omit<
      Extract<NormalizedNetworkOverride['action'], {type: 'fulfill'}>,
      'body'
    > & {bodyByteLength: number})
  | Exclude<NormalizedNetworkOverride['action'], {type: 'fulfill'}>;

export interface OverrideRuleSummary {
  ruleId: string;
  match: NormalizedNetworkOverride['match'];
  action: OverrideActionSummary;
  priority: number;
  delayMs: number;
  matchedCount: number;
  completedCount: number;
  cancelledCount: number;
  pendingCount: number;
}

export interface OverrideListing {
  pageId: number;
  interceptionState: OverrideInterceptionState;
  rules: OverrideRuleSummary[];
  pendingCount: number;
  lastError?: {message: string; uncertainRequestCount: number};
}

export interface OverrideAddResult {
  pageId: number;
  ruleId: string;
  rule: OverrideRuleSummary;
  interceptionState: OverrideInterceptionState;
}

export interface OverrideRemoveResult {
  pageId: number;
  removed: boolean;
  cancelledRequestCount: number;
  interceptionState: OverrideInterceptionState;
}

export interface OverrideClearResult {
  pageId: number;
  removedRuleCount: number;
  cancelledRequestCount: number;
  interceptionState: OverrideInterceptionState;
}

export class NetworkOverrideCleanupError extends Error {
  constructor(
    message: string,
    readonly interceptionState: OverrideInterceptionState,
    readonly uncertainRequestCount: number,
  ) {
    super(
      `${message} (interceptionState: ${interceptionState}, uncertainRequestCount: ${uncertainRequestCount})`,
    );
  }
}
