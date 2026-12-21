/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {safeToolError} from './errorHandling.js';

export function validateBackgroundPopupUrl(value: string): URL {
  try {
    const url = new URL(value);
    if (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password &&
      url.href === `${url.origin}${url.pathname}`
    ) {
      return url;
    }
  } catch {
    // Invalid caller input must not appear in diagnostics.
  }
  throw safeToolError(
    'backgroundPopupUrl must be an absolute HTTP(S) origin and pathname without credentials, query or fragment.',
  );
}

export function validateCapturedPopupUrl(
  value: string,
  expectedValue: string,
): URL {
  const expected = validateBackgroundPopupUrl(expectedValue);
  try {
    const url = new URL(value);
    if (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password &&
      url.origin === expected.origin &&
      url.pathname === expected.pathname
    ) {
      return url;
    }
  } catch {
    // Captured URLs can contain credentials or generated query secrets.
  }
  throw safeToolError(
    'Captured popup does not match the permitted HTTP(S) destination.',
  );
}
