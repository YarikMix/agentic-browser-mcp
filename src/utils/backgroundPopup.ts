/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export function validateBackgroundPopupUrl(value: string): URL {
  const message =
    'backgroundPopupUrl must be an absolute HTTP(S) origin and pathname without credentials, query or fragment.';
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
  } catch (error) {
    throw new Error(message, {cause: error});
  }
  throw new Error(message);
}

export function validateCapturedPopupUrl(
  value: string,
  expectedValue: string,
): URL {
  const expected = validateBackgroundPopupUrl(expectedValue);
  const message =
    'Captured popup does not match the permitted HTTP(S) destination.';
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
  } catch (error) {
    throw new Error(message, {cause: error});
  }
  throw new Error(message);
}
