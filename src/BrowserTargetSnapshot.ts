/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {OwnershipError} from './ownership/types.js';
import {
  CdpBrowser,
  type Browser,
  type Protocol,
} from './third_party/browser.js';

export async function readBrowserTargetSnapshot(
  browser: Browser,
): Promise<Protocol.Target.TargetInfo[]> {
  if (!(browser instanceof CdpBrowser)) {
    throw new OwnershipError('BROWSER_ID_UNAVAILABLE');
  }
  // Cached browser targets can belong to a disconnected peer. Query this
  // browser's live root connection without attaching to one of those targets.
  const {targetInfos} = await browser._connection.send('Target.getTargets');
  return targetInfos;
}
