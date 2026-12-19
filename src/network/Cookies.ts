/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {isIP} from 'node:net';
import {domainToASCII} from 'node:url';

import type {BrowserContext, Cookie} from '../third_party/browser.js';
import {zod} from '../third_party/index.js';
import {isCookieProtocolLoggingEnabled} from '../utils/logger.js';

function isCanonicalDomain(domain: string): boolean {
  if (!domain || /[^\x21-\x7e]|[\/@?#*%\\]/.test(domain)) {
    return false;
  }
  const host = domain.startsWith('.') ? domain.slice(1) : domain;
  try {
    if (new URL(`http://${host}/`).hostname !== host) {
      return false;
    }
    if (host.startsWith('[')) {
      return !domain.startsWith('.') && isIP(host.slice(1, -1)) === 6;
    }
    if (host.includes(':') || domainToASCII(host) !== host) {
      return false;
    }
    if (isIP(host)) {
      return !domain.startsWith('.');
    }
    return (
      host.length <= 253 &&
      host
        .split('.')
        .every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    );
  } catch {
    return false;
  }
}

const domainSchema = zod.string().refine(isCanonicalDomain, {
  message: 'Expected an exact canonical ASCII cookie domain',
});
const pathSchema = zod.string().regex(/^\/[^\x00-\x1f\x7f]*$/);
const partitionSchema: zod.ZodObject<
  {
    sourceOrigin: zod.ZodString;
    hasCrossSiteAncestor: zod.ZodBoolean;
  },
  zod.core.$strict
> = zod
  .object({
    sourceOrigin: zod.string().refine(
      value => {
        try {
          const url = new URL(value);
          return (
            ['https:', 'http:'].includes(url.protocol) && url.origin === value
          );
        } catch {
          return false;
        }
      },
      {message: 'Expected a canonical HTTP(S) partition origin'},
    ),
    hasCrossSiteAncestor: zod.boolean(),
  })
  .strict();

export const cookieListSchema: zod.ZodObject<
  {
    pageId: zod.ZodNumber;
    domain: zod.ZodString;
    name: zod.ZodOptional<zod.ZodString>;
  },
  zod.core.$strict
> = zod
  .object({
    pageId: zod.number().int().positive(),
    domain: domainSchema,
    name: zod.string().optional(),
  })
  .strict();

type CookieSelection =
  | {
      kind: 'one';
      name: string;
      path?: string;
      partitionKey?: zod.infer<typeof partitionSchema> | null;
    }
  | {kind: 'all'; confirmDomain: string};

export const cookieDeleteSchema: zod.ZodObject<
  {
    pageId: zod.ZodNumber;
    domain: zod.ZodString;
    selection: zod.ZodType<CookieSelection>;
  },
  zod.core.$strict
> = zod
  .object({
    pageId: zod.number().int().positive(),
    domain: domainSchema,
    selection: zod.discriminatedUnion('kind', [
      zod
        .object({
          kind: zod.literal('one'),
          name: zod.string(),
          path: pathSchema.optional(),
          partitionKey: partitionSchema.nullable().optional(),
        })
        .strict(),
      zod
        .object({
          kind: zod.literal('all'),
          confirmDomain: domainSchema,
        })
        .strict(),
    ]),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (
      input.selection.kind === 'all' &&
      input.selection.confirmDomain !== input.domain
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['selection', 'confirmDomain'],
        message: 'Confirmation must match the exact domain',
      });
    }
  });

export type CookieListInput = zod.infer<typeof cookieListSchema>;
export type CookieDeleteInput = zod.infer<typeof cookieDeleteSchema>;
type PartitionKey = zod.infer<typeof partitionSchema> | null | 'unsupported';
export interface CookieListing {
  domain: string;
  count: number;
  cookies: Array<
    Pick<
      Cookie,
      | 'name'
      | 'path'
      | 'httpOnly'
      | 'secure'
      | 'sameSite'
      | 'session'
      | 'expires'
    > & {partitionKey: PartitionKey}
  >;
}
export interface CookieDeletion {
  status:
    | 'deleted'
    | 'not_found'
    | 'ambiguous'
    | 'unsupported'
    | 'remaining'
    | 'uncertain';
  matched: number;
  remaining?: number;
}

function partitionKey(cookie: Cookie): PartitionKey {
  if (cookie.partitionKeyOpaque) {
    return 'unsupported';
  }
  if (cookie.partitionKey === undefined) {
    return null;
  }
  const parsed = partitionSchema.safeParse(cookie.partitionKey);
  return parsed.success ? parsed.data : 'unsupported';
}

function samePartition(a: PartitionKey, b: PartitionKey): boolean {
  if (
    typeof a !== 'object' ||
    a === null ||
    typeof b !== 'object' ||
    b === null
  ) {
    return a === b;
  }
  return (
    a.sourceOrigin === b.sourceOrigin &&
    a.hasCrossSiteAncestor === b.hasCrossSiteAncestor
  );
}

function assertSafeLogging(): void {
  if (isCookieProtocolLoggingEnabled()) {
    throw new Error('COOKIE_PROTOCOL_LOGGING_ENABLED');
  }
}

async function readCookies(store: BrowserContext): Promise<Cookie[]> {
  try {
    return await store.cookies();
  } catch {
    throw new Error('COOKIE_READ_FAILED');
  }
}

export async function listCookies(
  store: BrowserContext,
  input: CookieListInput,
): Promise<CookieListing> {
  assertSafeLogging();
  const cookies = (await readCookies(store))
    .filter(
      cookie =>
        cookie.domain === input.domain &&
        (input.name === undefined || cookie.name === input.name),
    )
    .map(cookie => ({
      name: cookie.name,
      path: cookie.path,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      ...(cookie.sameSite === undefined ? {} : {sameSite: cookie.sameSite}),
      session: cookie.session,
      expires: cookie.expires,
      partitionKey: partitionKey(cookie),
    }));
  return {domain: input.domain, count: cookies.length, cookies};
}

export async function deleteCookies(
  store: BrowserContext,
  input: CookieDeleteInput,
  signal?: AbortSignal,
  beforeWrite?: () => Promise<void>,
): Promise<CookieDeletion> {
  assertSafeLogging();
  const {selection} = input;
  const matches = (cookie: Cookie): boolean => {
    if (cookie.domain !== input.domain) {
      return false;
    }
    return (
      selection.kind === 'all' ||
      (cookie.name === selection.name &&
        (selection.path === undefined || cookie.path === selection.path) &&
        (selection.partitionKey === undefined ||
          samePartition(partitionKey(cookie), selection.partitionKey)))
    );
  };
  const selected = (await readCookies(store)).filter(matches);
  const matched = selected.length;
  if (!matched) {
    return {status: 'not_found', matched};
  }
  if (selection.kind === 'one' && matched > 1) {
    return {status: 'ambiguous', matched};
  }
  const keys = new Set<string>();
  for (const cookie of selected) {
    const partition = partitionKey(cookie);
    const key = JSON.stringify([cookie.name, cookie.path, partition]);
    if (
      partition === 'unsupported' ||
      !pathSchema.safeParse(cookie.path).success ||
      keys.has(key)
    ) {
      return {status: 'unsupported', matched};
    }
    keys.add(key);
  }
  let failed = false;
  await beforeWrite?.();
  assertSafeLogging();
  signal?.throwIfAborted();
  try {
    await store.deleteCookie(...selected);
  } catch {
    failed = true;
  }
  try {
    assertSafeLogging();
    const remaining = (await readCookies(store)).filter(matches).length;
    return {
      status: failed ? 'uncertain' : remaining ? 'remaining' : 'deleted',
      matched,
      remaining,
    };
  } catch {
    return {status: 'uncertain', matched};
  }
}
