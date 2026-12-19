/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export function redactOwnershipTokens(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const redacted = {...params};
  for (const key of ['resumeToken', 'transferToken']) {
    if (Object.hasOwn(redacted, key)) {
      redacted[key] = '[redacted]';
    }
  }
  return redacted;
}
