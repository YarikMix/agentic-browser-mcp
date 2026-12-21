// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {zod} from '../third_party/index.js';

import {formatValidationIssue, safeToolError} from './errorHandling.js';

export function zodTransform<Input, Output>(
  transform: (arg: Input) => Output,
): (arg: Input, ctx: zod.RefinementCtx) => Output {
  return (arg: Input, ctx: zod.RefinementCtx): Output => {
    try {
      return transform(arg);
    } catch (error) {
      if (error instanceof zod.ZodError) {
        for (const issue of error.issues) {
          ctx.addIssue({
            code: 'custom',
            message: issue.message,
            path: issue.path,
            params: {diagnostic: safeToolError(formatValidationIssue(issue))},
          });
        }
      } else {
        ctx.addIssue({
          code: 'custom',
          message: error instanceof Error ? error.message : String(error),
          params: {diagnostic: error},
        });
      }
      return zod.NEVER;
    }
  };
}
