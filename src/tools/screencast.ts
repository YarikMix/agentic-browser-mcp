/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {ParsedArguments} from '../config/mcp-options.js';
import type {
  Page,
  ScreenRecorder,
  ScreenRecording,
  VideoFormat,
} from '../third_party/browser.js';
import {zod} from '../third_party/index.js';
import {
  safeDiagnostic,
  markToolError,
  safeToolError,
} from '../utils/errorHandling.js';

import {ToolCategory} from './categories.js';
import {definePageTool, type PageToolFactory} from './ToolDefinition.js';

async function generateTempFilePath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chrome-devtools-mcp-'));
  return path.join(dir, `screencast.mp4`);
}

type SupportedVideoExtension = '.webm' | '.mp4';

const supportedExtensions: SupportedVideoExtension[] = ['.webm', '.mp4'];

/**
 * Resolves the output extension for the legacy ffmpeg-based recorder.
 *
 * Matches the extension case-insensitively so e.g. `.WEBM` is recognized as
 * WebM. An explicitly requested but unsupported extension is rejected rather
 * than being silently rewritten to `.mp4` (which would change both the format
 * and the output path from what was requested). A missing extension falls
 * back to `.mp4`. The matched extension is normalized to lower case.
 */
function getLegacyExtension(filePath: string): SupportedVideoExtension {
  const requestedExtension = path.extname(filePath);
  const matchedExtension = supportedExtensions.find(
    supportedExtension =>
      supportedExtension === requestedExtension.toLowerCase(),
  );
  if (!matchedExtension && requestedExtension !== '') {
    throw markToolError(
      new Error(
        `Unsupported screencast file extension "${requestedExtension}". ` +
          `Supported formats: ${supportedExtensions.join(', ')} (case-insensitive).`,
      ),
      safeDiagnostic`Unsupported screencast file extension "${requestedExtension}". ` +
        `Supported formats: ${supportedExtensions.join(', ')} (case-insensitive).`,
    );
  }
  return matchedExtension ?? '.mp4';
}

// Размер области захвата в физических пикселях.
async function getCapturePixelSize(
  pptrPage: Page,
  browserWindow: boolean,
): Promise<{maxWidth: number; maxHeight: number}> {
  const {width, height, dpr} = await pptrPage.evaluate(
    (useWindowSize: boolean) => ({
      width: useWindowSize
        ? window.outerWidth || window.innerWidth
        : window.innerWidth,
      height: useWindowSize
        ? window.outerHeight || window.innerHeight
        : window.innerHeight,
      dpr: window.devicePixelRatio,
    }),
    browserWindow,
  );
  const scale = browserWindow ? Math.max(1, dpr) : dpr;
  return {
    maxWidth: Math.max(1, Math.round(width * scale)),
    maxHeight: Math.max(1, Math.round(height * scale)),
  };
}

export const startScreencast: PageToolFactory = definePageTool(
  (args: ParsedArguments) => ({
    name: 'screencast_start',
    pageEffect: 'mutation',
    description:
      'Starts recording the target page, or its isolated browser window when browserWindow is true. Window recording includes browser UI and whichever tab is active; it does not activate the target tab.',
    annotations: {
      category: ToolCategory.DEBUGGING,
      readOnlyHint: false,
    },
    schema: {
      browserWindow: zod
        .boolean()
        .optional()
        .describe(
          'Record the browser window, including browser UI and the active tab, instead of the page viewport. Requires Chrome 159+ launched by this direct MCP stdio process with --isolated, a temporary profile and pipe transport, without attach, custom profiles or launch overrides. Rejected in CLI/daemon, shared OMP connections, legacy recorder and unsupported or unconfirmed modes; never falls back to page recording. Not supported for undocked DevTools or chrome-headless-shell. Defaults to false.',
        ),
      filePath: zod
        .string()
        .optional()
        .describe(
          args?.experimentalScreencast
            ? `Output file path (${supportedExtensions.join(',')} are supported). Uses mkdtemp to generate a unique path if not provided.`
            : 'Output file path (.mp4). Uses mkdtemp to generate a unique path if not provided.',
        ),
    },
    blockedByDialog: false,
    concurrency: 'exclusive',
    verifyFilesSchema: {
      filePath: true,
    },
    handler: async (request, response, context) => {
      const page = request.page;
      if (page.getScreenRecorder() !== null) {
        response.appendResponseLine(
          'Error: a screencast recording is already in progress. Use screencast_stop to stop it before starting a new one.',
        );
        return;
      }

      const browserWindow = Boolean(request.params.browserWindow);
      if (browserWindow) {
        const unsupported = (): Error =>
          safeToolError(
            'browserWindow recording requires Chrome 159+ in an isolated direct MCP stdio process with a server-launched temporary profile and pipe transport; attach, CLI/daemon, legacy and launch overrides are not supported.',
          );
        if (
          !args.isolated ||
          args.browserUrl !== undefined ||
          args.wsEndpoint !== undefined ||
          args.autoConnect ||
          args.userDataDir !== undefined ||
          args.executablePath !== undefined ||
          args.chromeArg?.length ||
          args.ignoreDefaultChromeArg?.length ||
          args.viaCli ||
          args.experimentalScreencast
        ) {
          throw unsupported();
        }
        // Флаг изоляции не доказывает, что текущий Chrome запущен нами по pipe.
        const browser = page.pptrPage.browser();
        if (!browser.process() || browser.wsEndpoint() !== '') {
          throw unsupported();
        }
        const version = /^(?:Headless)?Chrome\/(\d+)\./.exec(
          await browser.version(),
        );
        if (!version || Number(version[1]) < 159) {
          throw unsupported();
        }
      }

      const requestedFilePath = request.params.filePath;
      const filePath = requestedFilePath ?? (await generateTempFilePath());

      // The built-in Chrome recorder (page.record) always produces mp4. The
      // legacy ffmpeg recorder (page.screencast) also supports WebM.
      const useLegacy = Boolean(args?.experimentalScreencast);
      const extension = useLegacy ? getLegacyExtension(filePath) : '.mp4';
      const resolvedPath = await context.ensureExtension(filePath, extension);

      let recorder: ScreenRecorder | ScreenRecording;
      try {
        if (useLegacy) {
          const format: VideoFormat = extension === '.webm' ? 'webm' : 'mp4';
          recorder = await page.pptrPage.screencast({
            path: resolvedPath,
            format,
            ffmpegPath: args?.experimentalFfmpegPath,
            fps: args?.screencastFps,
          });
        } else {
          // Явные размеры предотвращают уменьшение кадров Chrome по умолчанию.
          const {maxWidth, maxHeight} = await getCapturePixelSize(
            page.pptrPage,
            browserWindow,
          );
          recorder = await page.pptrPage.record({
            path: resolvedPath,
            fps: args?.screencastFps,
            maxWidth,
            maxHeight,
            ...(browserWindow ? {browserWindow: true} : {}),
          });
        }
      } catch (err) {
        // If we generated a temporary directory for this recording, remove it so
        // a failed start (e.g. ffmpeg missing) does not leak an empty directory.
        if (requestedFilePath === undefined) {
          try {
            await fs.rm(path.dirname(resolvedPath), {
              recursive: true,
              force: true,
            });
          } catch {
            // no-op
          }
        }
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('ENOENT') && message.includes('ffmpeg')) {
          throw safeToolError(
            'ffmpeg is required for screencast recording but was not found. ' +
              'Install ffmpeg (https://ffmpeg.org/) and ensure it is available in your PATH.',
          );
        }
        if (
          message.includes('Page.startScreenRecording') &&
          message.includes("wasn't found")
        ) {
          throw safeToolError(
            'The connected Chrome does not support screen recording. Update Chrome to a newer version.',
          );
        }
        throw err;
      }

      page.setScreenRecorder({recorder, filePath: resolvedPath});

      response.appendResponseLine(
        `Screencast recording started. The recording will be saved to ${resolvedPath}. Use ${stopScreencast(args).name} to stop recording.`,
      );
    },
  }),
);

export const stopScreencast: PageToolFactory = definePageTool(() => ({
  name: 'screencast_stop',
  pageEffect: 'mutation',
  description: 'Stops the active screencast recording on the target page.',
  annotations: {
    category: ToolCategory.DEBUGGING,
    readOnlyHint: false,
  },
  schema: {},
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const page = request.page;
    const data = page.getScreenRecorder();
    if (!data) {
      response.appendResponseLine(
        'Error: no active screencast recording to stop.',
      );
      return;
    }
    try {
      await data.recorder.stop();
      response.appendResponseLine(
        `The screencast recording has been stopped and saved to ${data.filePath}.`,
      );
    } finally {
      page.setScreenRecorder(null);
    }
  },
}));
