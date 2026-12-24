/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import assert from 'node:assert';
import {WriteStream} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {finished} from 'node:stream/promises';
import {afterEach, describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';
import {runInNewContext} from 'node:vm';
import sinon from 'sinon';

import {ConfigLocator} from '../../src/config/ConfigLocator.js';
import {ConfigParser} from '../../src/config/ConfigParser.js';
import {
  CdpFrame,
  CdpPage,
  CdpScreenRecording,
} from '../../src/third_party/browser.js';
import {startScreencast, stopScreencast} from '../../src/tools/screencast.js';
import {parseToolParams} from '../../src/tools/ToolDefinition.js';
import {createHandlerMocks, createMockCDPSession} from '../mocks.js';
import {createTempDir, html, withMcpContext} from '../utils.js';

function parseArgs(...argv: string[]) {
  const locator = new ConfigLocator();
  sinon.stub(locator, 'locate').returns(undefined);
  return new ConfigParser(
    'test',
    ['node', 'test', ...argv],
    {CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true'},
    false,
    locator,
  ).parse();
}

const outputStreams = new Set<WriteStream>();
afterEach(async () => {
  for (const stream of outputStreams) {
    stream.end();
    await finished(stream);
  }
  outputStreams.clear();
});

function createScreencastMocks() {
  const {page, context, response, args} = createHandlerMocks();
  const mockRecording = sinon.createStubInstance(CdpScreenRecording);
  page.pptrPage.record.resolves(mockRecording);
  mockRecording.pipe.callsFake(destination => {
    assert.ok(destination instanceof WriteStream);
    outputStreams.add(destination);
    return destination;
  });
  page.pptrPage.evaluate.resolves({width: 800, height: 600, dpr: 2});
  page.getScreenRecorder.returns(null);
  return {page, context, response, mockRecording, args};
}

function createNativeRecordingMocks() {
  const mocks = createScreencastMocks();
  const pptrPage = sinon.createStubInstance(CdpPage);
  const frame = sinon.createStubInstance(CdpFrame);
  const client = createMockCDPSession();
  sinon.stub(frame, 'client').get(() => client);
  pptrPage.mainFrame.returns(frame);
  pptrPage.evaluate.resolves({width: 800, height: 600, dpr: 2});
  pptrPage.createScreenRecording.callsFake(
    options => new CdpScreenRecording(pptrPage, options, () => undefined),
  );
  pptrPage.record.callsFake(options =>
    CdpPage.prototype.record.call(pptrPage, options),
  );
  Object.defineProperty(mocks.page, 'pptrPage', {value: pptrPage});
  client.send.withArgs('Page.startScreenRecording').resolves({stream: 'video'});
  client.send.withArgs('IO.read').resolves({
    data: 'AAAAFGZ0eXBpc29tAAAAAGlzb20=',
    base64Encoded: true,
    eof: true,
  });
  return {...mocks, pptrPage, client};
}

describe('screencast', () => {
  describe('screencast_start', () => {
    it('starts an mp4 recording with filePath', async () => {
      const {page, context, response, mockRecording, args} =
        createScreencastMocks();

      using directory = createTempDir();
      const filePath: `${string}.mp4` = `${directory.path}/test-recording.mp4`;
      context.ensureExtension.resolves(filePath);

      await startScreencast(args).handler(
        {params: {filePath}, page},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(
        context.ensureExtension,
        filePath,
        '.mp4',
      );
      sinon.assert.calledOnceWithExactly(page.pptrPage.record, {
        fps: undefined,
        maxWidth: 1600,
        maxHeight: 1200,
      });
      sinon.assert.notCalled(page.pptrPage.screencast);
      sinon.assert.calledOnceWithExactly(page.setScreenRecorder, {
        recorder: mockRecording,
        filePath,
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        `Screencast recording started. The recording will be saved to ${filePath}. Use screencast_stop to stop recording.`,
      );
    });

    it('starts a recording with temp file when no filePath', async () => {
      const {page, context, response, mockRecording, args} =
        createScreencastMocks();
      using directory = createTempDir();
      sinon.stub(fs, 'mkdtemp').resolves(directory.path);
      const expectedPath: `${string}.mp4` = `${directory.path}/screencast.mp4`;
      context.ensureExtension.resolves(expectedPath);

      await startScreencast(args).handler(
        {params: {}, page},
        response,
        context,
      );

      sinon.assert.calledOnce(context.ensureExtension);
      assert.ok(context.ensureExtension.firstCall.args[0].endsWith('.mp4'));
      assert.strictEqual(context.ensureExtension.firstCall.args[1], '.mp4');
      sinon.assert.calledOnceWithExactly(page.pptrPage.record, {
        fps: undefined,
        maxWidth: 1600,
        maxHeight: 1200,
      });
      sinon.assert.calledOnceWithExactly(page.setScreenRecorder, {
        recorder: mockRecording,
        filePath: expectedPath,
      });
    });

    it('errors if a recording is already active', async () => {
      const {page, context, response, mockRecording, args} =
        createScreencastMocks();
      page.getScreenRecorder.returns({
        recorder: mockRecording,
        filePath: `${path.join(os.tmpdir(), 'existing')}.mp4`,
      });

      await startScreencast(args).handler(
        {params: {}, page},
        response,
        context,
      );

      sinon.assert.notCalled(context.ensureExtension);
      sinon.assert.notCalled(page.pptrPage.record);
      sinon.assert.notCalled(page.setScreenRecorder);
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Error: a screencast recording is already in progress. Use screencast_stop to stop it before starting a new one.',
      );
    });

    it('passes screencast fps from --screencast-fps to puppeteer', async () => {
      const {page, context, response} = createScreencastMocks();
      using directory = createTempDir();
      const filePath: `${string}.mp4` = `${directory.path}/test.mp4`;
      context.ensureExtension.resolves(filePath);

      await startScreencast(parseArgs('--screencast-fps=10')).handler(
        {params: {filePath}, page},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(page.pptrPage.record, {
        fps: 10,
        maxWidth: 1600,
        maxHeight: 1200,
      });
    });

    it('provides a clear error when Chrome does not support recording', async () => {
      const {page, context, response, args} = createScreencastMocks();
      context.ensureExtension.callsFake(async filePath => `${filePath}.mp4`);
      page.pptrPage.record.rejects(
        new Error(
          "Protocol error (Page.startScreenRecording): 'Page.startScreenRecording' wasn't found",
        ),
      );

      await assert.rejects(
        startScreencast(args).handler({params: {}, page}, response, context),
        /The connected Chrome does not support screen recording/,
      );

      const tempPath = context.ensureExtension.firstCall.args[0];
      assert.ok(tempPath);
      await assert.rejects(fs.access(path.dirname(tempPath)));
      sinon.assert.notCalled(page.setScreenRecorder);
    });

    for (const params of [
      {browserWindow: true},
      {browserWindow: false},
      {filePath: '/tmp/recording.webm'},
      {filePath: '/tmp/recording.WEBM'},
      {filePath: '/tmp/recording.avi'},
      {filePath: 'file:///tmp/demo/clip%2Ewebm'},
      {filePath: 'file:///tmp/demo/clip.mp4?query'},
      {filePath: 'file:///tmp/demo/clip.mp4#fragment'},
      {filePath: 'file:///tmp/demo/clip.mp4?'},
      {filePath: 'file:///tmp/demo/clip.mp4#'},
      {format: 'webm'},
    ]) {
      it(`rejects unsupported recording input ${JSON.stringify(params)} without side effects`, async () => {
        const {page, context, response, args} = createScreencastMocks();
        const mkdir = sinon.stub(fs, 'mkdtemp');
        const open = sinon.stub(fs, 'open');
        const parents = sinon.stub(fs, 'mkdir');
        const tool = startScreencast(args);
        await assert.rejects(async () => {
          const parsed = parseToolParams(tool.schema, {pageId: 1, ...params});
          await tool.handler({params: parsed, page}, response, context);
        }, /Invalid tool arguments/);
        sinon.assert.notCalled(mkdir);
        sinon.assert.notCalled(open);
        sinon.assert.notCalled(parents);
        sinon.assert.notCalled(context.ensureExtension);
        sinon.assert.notCalled(page.pptrPage.evaluate);
        sinon.assert.notCalled(page.pptrPage.record);
        sinon.assert.notCalled(page.pptrPage.screencast);
        sinon.assert.notCalled(page.setScreenRecorder);
      });
    }

    for (const [dpr, maxWidth, maxHeight] of [
      [2, 1600, 1200],
      [0.5, 400, 300],
      [0, 1, 1],
    ]) {
      it(`records only the page viewport at DPR ${dpr}`, async () => {
        const {page, context, response, args} = createScreencastMocks();
        page.pptrPage.evaluate.callsFake(async fn => {
          assert.equal(typeof fn, 'function');
          return runInNewContext(`(${fn.toString()})()`, {
            window: {
              innerWidth: 800,
              innerHeight: 600,
              outerWidth: 1280,
              outerHeight: 900,
              devicePixelRatio: dpr,
            },
          });
        });
        using directory = createTempDir();
        const filePath: `${string}.mp4` = `${directory.path}/page.mp4`;
        context.ensureExtension.resolves(filePath);
        await startScreencast(args).handler(
          {params: {filePath}, page},
          response,
          context,
        );
        sinon.assert.calledOnceWithExactly(page.pptrPage.record, {
          fps: undefined,
          maxWidth,
          maxHeight,
        });
        sinon.assert.notCalled(page.pptrPage.browser);
        sinon.assert.notCalled(page.pptrPage.screencast);
      });
    }

    it('removes generated output if path resolution fails before recording', async () => {
      const {page, context, response, args} = createScreencastMocks();
      using directory = createTempDir();
      sinon.stub(fs, 'mkdtemp').resolves(directory.path);
      const error = new Error('output path unavailable');
      context.ensureExtension.rejects(error);
      await assert.rejects(
        startScreencast(args).handler({params: {}, page}, response, context),
        failure => failure === error,
      );
      await assert.rejects(fs.access(directory.path));
      sinon.assert.notCalled(page.pptrPage.record);
      sinon.assert.notCalled(page.setScreenRecorder);
    });

    it('preserves caller output and the original cause when native recording fails', async () => {
      const {page, context, response, args, client} =
        createNativeRecordingMocks();
      using directory = createTempDir();
      const filePath: `${string}.mp4` = `${directory.path}/existing.mp4`;
      await fs.writeFile(filePath, 'existing recording');
      context.ensureExtension.resolves(filePath);
      const error = new Error('native recording failed', {
        cause: new Error('inner'),
      });
      client.send.withArgs('Page.startScreenRecording').rejects(error);
      await assert.rejects(
        startScreencast(args).handler(
          {params: {filePath}, page},
          response,
          context,
        ),
        failure => failure === error,
      );
      assert.equal(await fs.readFile(filePath, 'utf8'), 'existing recording');
      sinon.assert.notCalled(page.pptrPage.screencast);
      sinon.assert.notCalled(page.setScreenRecorder);
    });
  });

  it('records native output bytes to a decoded local MP4 URL with private permissions', async () => {
    const {page, context, response, args, client} =
      createNativeRecordingMocks();
    using directory = createTempDir();
    const filePath: `${string}.mp4` = `${directory.path}/nested/clip.mp4`;
    context.ensureExtension.resolves(filePath);
    const tool = startScreencast(args);
    const params = parseToolParams(tool.schema, {
      pageId: 1,
      filePath: pathToFileURL(filePath).href.replace('.mp4', '%2Emp4'),
    });
    await tool.handler({params, page}, response, context);
    const recording = page.setScreenRecorder.firstCall.args[0];
    assert.ok(recording);
    try {
      sinon.assert.calledOnceWithExactly(
        context.ensureExtension,
        filePath,
        '.mp4',
      );
      await recording.recorder.stop();
      assert.deepEqual(
        await fs.readFile(filePath),
        Buffer.from('AAAAFGZ0eXBpc29tAAAAAGlzb20=', 'base64'),
      );
      assert.equal((await fs.stat(filePath)).mode & 0o777, 0o600);
      sinon.assert.calledWithExactly(client.send, 'Page.stopScreenRecording');
      sinon.assert.calledWithExactly(client.send, 'IO.close', {
        handle: 'video',
      });
    } finally {
      await recording.recorder.stop();
    }
  });

  it('replaces existing native output without retaining its old suffix', async () => {
    const {page, context, response, args} = createNativeRecordingMocks();
    using directory = createTempDir();
    const filePath: `${string}.mp4` = `${directory.path}/existing.mp4`;
    await fs.writeFile(filePath, 'previous recording with a longer payload');
    context.ensureExtension.resolves(filePath);
    await startScreencast(args).handler(
      {params: {filePath}, page},
      response,
      context,
    );
    const recording = page.setScreenRecorder.firstCall.args[0];
    assert.ok(recording);
    try {
      await recording.recorder.stop();
      assert.deepEqual(
        await fs.readFile(filePath),
        Buffer.from('AAAAFGZ0eXBpc29tAAAAAGlzb20=', 'base64'),
      );
    } finally {
      await recording.recorder.stop();
    }
  });

  it('stops the native recorder and removes newly created parents when output attachment fails', async () => {
    const {page, context, response, args, client} =
      createNativeRecordingMocks();
    using directory = createTempDir();
    const filePath: `${string}.mp4` = `${directory.path}/nested/child/clip.mp4`;
    context.ensureExtension.resolves(filePath);
    const error = new Error('output open failed');
    sinon.stub(fs, 'open').rejects(error);
    await assert.rejects(
      startScreencast(args).handler(
        {params: {filePath}, page},
        response,
        context,
      ),
      failure => failure === error,
    );
    sinon.assert.calledWithExactly(client.send, 'Page.stopScreenRecording');
    sinon.assert.calledWithExactly(client.send, 'IO.close', {handle: 'video'});
    sinon.assert.notCalled(page.setScreenRecorder);
    assert.deepEqual(await fs.readdir(directory.path), []);
  });

  it('preserves the attachment exception when recorder cleanup fails and removes its new output', async () => {
    const {page, context, response, args, mockRecording} =
      createScreencastMocks();
    using directory = createTempDir();
    const filePath: `${string}.mp4` = `${directory.path}/nested/child/clip.mp4`;
    context.ensureExtension.resolves(filePath);
    const error = new Error('pipe failed');
    mockRecording.pipe.throws(error);
    mockRecording.stop.rejects(new Error('cleanup failed'));
    await assert.rejects(
      startScreencast(args).handler(
        {params: {filePath}, page},
        response,
        context,
      ),
      failure => failure === error,
    );
    sinon.assert.calledOnceWithExactly(mockRecording.stop);
    sinon.assert.notCalled(page.setScreenRecorder);
    assert.deepEqual(await fs.readdir(directory.path), []);
  });

  it('does not follow an output symlink after native startup', async () => {
    const {page, context, response, args, client} =
      createNativeRecordingMocks();
    using directory = createTempDir();
    const target = `${directory.path}/existing.mp4`;
    const filePath: `${string}.mp4` = `${directory.path}/link.mp4`;
    await fs.writeFile(target, 'existing recording');
    await fs.symlink(target, filePath);
    context.ensureExtension.resolves(filePath);
    await assert.rejects(
      startScreencast(args).handler(
        {params: {filePath}, page},
        response,
        context,
      ),
      {code: 'ELOOP'},
    );
    assert.equal(await fs.readFile(target, 'utf8'), 'existing recording');
    sinon.assert.calledWithExactly(client.send, 'Page.stopScreenRecording');
    sinon.assert.notCalled(page.setScreenRecorder);
  });

  describe('screencast_stop', () => {
    it('returns an error message if no recording is active', async () => {
      const {page, context, response, args} = createScreencastMocks();
      await stopScreencast(args).handler({params: {}, page}, response, context);
      sinon.assert.notCalled(page.setScreenRecorder);
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Error: no active screencast recording to stop.',
      );
    });

    it('stops an active recording and reports the file path', async () => {
      const {page, context, response, mockRecording, args} =
        createScreencastMocks();
      const filePath = `${path.join(os.tmpdir(), 'test-recording')}.mp4`;
      page.getScreenRecorder.returns({
        recorder: mockRecording,
        filePath,
      });

      await stopScreencast(args).handler({params: {}, page}, response, context);

      sinon.assert.calledOnce(mockRecording.stop);
      sinon.assert.calledOnceWithExactly(page.setScreenRecorder, null);
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        `The screencast recording has been stopped and saved to ${filePath}.`,
      );
    });

    it('clears the recorder even if stop() throws', async () => {
      const {page, context, response, mockRecording, args} =
        createScreencastMocks();
      mockRecording.stop.rejects(new Error('recording error'));
      const filePath = `${path.join(os.tmpdir(), 'test')}.mp4`;
      page.getScreenRecorder.returns({
        recorder: mockRecording,
        filePath,
      });

      await assert.rejects(
        stopScreencast(args).handler({params: {}, page}, response, context),
        /recording error/,
      );

      sinon.assert.calledOnce(mockRecording.stop);
      sinon.assert.calledOnceWithExactly(page.setScreenRecorder, null);
    });
  });

  it('records two pages concurrently (e2e)', async () => {
    using tmpDir = createTempDir();
    await withMcpContext(async (response, context, args) => {
      const page1 = context.getSelectedMcpPage();
      const page2 = await context.newPage();
      await page1.pptrPage.setContent(html`<h1>Page 1</h1>`);
      await page2.pptrPage.setContent(html`<h1>Page 2</h1>`);

      const filePath1 = path.join(tmpDir.path, 'page1.mp4');
      const filePath2 = path.join(tmpDir.path, 'page2.mp4');

      await startScreencast(args).handler(
        {params: {filePath: filePath1}, page: page1},
        response,
        context,
      );
      await startScreencast(args).handler(
        {params: {filePath: filePath2}, page: page2},
        response,
        context,
      );

      await page1.pptrPage.evaluate(() => {
        document.body.style.background = 'red';
      });
      await page2.pptrPage.evaluate(() => {
        document.body.style.background = 'blue';
      });

      await stopScreencast(args).handler(
        {params: {}, page: page1},
        response,
        context,
      );
      await stopScreencast(args).handler(
        {params: {}, page: page2},
        response,
        context,
      );

      for (const filePath of [filePath1, filePath2]) {
        const content = await fs.readFile(filePath);
        assert.ok(content.length > 0, `${filePath} should not be empty`);
        // MP4 files start with a size-prefixed `ftyp` box.
        assert.strictEqual(content.subarray(4, 8).toString(), 'ftyp');
      }
    });
  });
});
