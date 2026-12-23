// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

export const TAB_SWITCH_EXTENSION_ID = 'bfgpgdnbokiknlpbanikkdicainnhmja';
export const TAB_SWITCH_ORIGIN: string = `chrome-extension://${TAB_SWITCH_EXTENSION_ID}`;
export const TAB_SWITCH_CONTROL_URL: string = `${TAB_SWITCH_ORIGIN}/control.html`;
export const TAB_SWITCH_MARKER_URL: string = `${TAB_SWITCH_ORIGIN}/marker.html`;
export const TAB_SWITCH_PROTOCOL = 2;
export const TAB_SWITCH_VERSION = '1.1';

export function isTabSwitchOrigin(url: URL): boolean {
  return (
    url.protocol === 'chrome-extension:' &&
    url.hostname.toLowerCase() === TAB_SWITCH_EXTENSION_ID
  );
}

// Только исходные marker-документы нужны Puppeteer до продуктовой навигации.
export function isTabSwitchMarker(url: string): boolean {
  return (
    url.startsWith(`${TAB_SWITCH_MARKER_URL}#`) &&
    /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(
      url.slice(TAB_SWITCH_MARKER_URL.length + 1),
    )
  );
}
