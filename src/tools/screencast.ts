/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import type {WriteStream} from 'node:fs';
import fs, {type FileHandle} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {finished} from 'node:stream/promises';

import type {ParsedArguments} from '../config/mcp-options.js';
import type {Page, ScreenRecording} from '../third_party/browser.js';
import {zod} from '../third_party/index.js';
import {fileUrlToPathWithPosixFallback} from '../utils/files.js';

import {ToolCategory} from './categories.js';
import {definePageTool, type PageToolFactory} from './ToolDefinition.js';

function normalizeFilePath(value: string): string {
  if (!/^file:/i.test(value)) {
    return value;
  }
  if (/[?#]/.test(value)) {
    throw new Error(
      'Screencast file URLs must not contain a query or fragment.',
    );
  }
  return fileUrlToPathWithPosixFallback(value);
}

async function generateTempFilePath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chrome-devtools-mcp-'));
  return path.join(dir, `screencast.mp4`);
}

// Размер области страницы в физических пикселях.
async function getCapturePixelSize(
  pptrPage: Page,
): Promise<{maxWidth: number; maxHeight: number}> {
  const {width, height, dpr} = await pptrPage.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    dpr: window.devicePixelRatio,
  }));
  return {
    maxWidth: Math.max(1, Math.round(width * dpr)),
    maxHeight: Math.max(1, Math.round(height * dpr)),
  };
}

export const startScreencast: PageToolFactory = definePageTool(
  (args: ParsedArguments) => ({
    name: 'screencast_start',
    pageEffect: 'mutation',
    description: 'Starts recording the target page viewport as MP4.',
    annotations: {
      category: ToolCategory.DEBUGGING,
      readOnlyHint: false,
    },
    schema: {
      filePath: zod
        .string()
        .refine(value => {
          try {
            const extension = path
              .extname(normalizeFilePath(value))
              .toLowerCase();
            return extension === '' || extension === '.mp4';
          } catch {
            return false;
          }
        }, 'Only MP4 screencast output is supported.')
        .optional()
        .describe(
          'Output file path (.mp4). Uses mkdtemp to generate a unique path if not provided.',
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

      const requestedFilePath = request.params.filePath;
      const filePath =
        requestedFilePath === undefined
          ? await generateTempFilePath()
          : normalizeFilePath(requestedFilePath);

      let recorder: ScreenRecording | undefined;
      let output: FileHandle | undefined;
      let stream: WriteStream | undefined;
      let firstCreatedDirectory: string | undefined;
      let createdOutput = false;
      let resolvedPath: `${string}.mp4` | undefined;
      try {
        resolvedPath = await context.ensureExtension(filePath, '.mp4');
        // Явные размеры предотвращают уменьшение кадров Chrome по умолчанию.
        const {maxWidth, maxHeight} = await getCapturePixelSize(page.pptrPage);
        recorder = await page.pptrPage.record({
          fps: args.screencastFps,
          maxWidth,
          maxHeight,
        });
        // Открываем файл только после успешного старта Chrome.
        firstCreatedDirectory = await fs.mkdir(path.dirname(resolvedPath), {
          recursive: true,
          mode: 0o700,
        });
        try {
          output = await fs.open(
            resolvedPath,
            fs.constants.O_WRONLY |
              fs.constants.O_CREAT |
              fs.constants.O_EXCL |
              fs.constants.O_NOFOLLOW,
            0o600,
          );
          createdOutput = true;
        } catch (error) {
          if (
            !error ||
            typeof error !== 'object' ||
            !('code' in error) ||
            error.code !== 'EEXIST'
          ) {
            throw error;
          }
          output = await fs.open(
            resolvedPath,
            fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
          );
        }
        stream = output.createWriteStream();
        recorder.pipe(stream);
        await output.truncate(0);
      } catch (err) {
        if (stream) {
          stream.destroy();
          await finished(stream).catch(() => {});
        } else if (output) {
          await output.close().catch(() => {});
        }
        await recorder?.stop().catch(() => {});
        if (createdOutput && resolvedPath) {
          await fs.rm(resolvedPath, {force: true}).catch(() => {});
        }
        if (firstCreatedDirectory && resolvedPath) {
          let directory = path.dirname(resolvedPath);
          while (true) {
            try {
              await fs.rmdir(directory);
            } catch {
              break;
            }
            if (directory === firstCreatedDirectory) {
              break;
            }
            directory = path.dirname(directory);
          }
        }
        // Удаляем только собственный временный каталог, включая отказ пути.
        if (requestedFilePath === undefined) {
          try {
            await fs.rm(path.dirname(filePath), {
              recursive: true,
              force: true,
            });
          } catch {
            // Ошибка уборки не заменяет исходную причину отказа записи.
          }
        }
        const message = err instanceof Error ? err.message : '';
        if (
          message.includes('Page.startScreenRecording') &&
          message.includes("wasn't found")
        ) {
          throw new Error(
            'The connected Chrome does not support screen recording. Update Chrome to a newer version.',
            {cause: err},
          );
        }
        throw err;
      }

      page.setScreenRecorder({recorder, filePath: resolvedPath});

      response.appendResponseLine(
        `Screencast recording started. The recording will be saved to ${resolvedPath}. Use screencast_stop to stop recording.`,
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
