// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {zod} from '../third_party/index.js';

import {formatToolDiagnostic} from './errorHandling.js';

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
            message:
              issue.code === 'custom'
                ? issue.message
                : `${issue.code}: ${issue.message}`,
            path: issue.path,
            params: issue.code === 'custom' ? issue.params : undefined,
          });
        }
      } else {
        ctx.addIssue({
          code: 'custom',
          message: formatToolDiagnostic(error, 'validation').message,
          params: {diagnostic: error},
        });
      }
      return zod.NEVER;
    }
  };
}
