/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {McpResponse} from '../../src/McpResponse.js';
import {TimeoutError, type Protocol} from '../../src/third_party/browser.js';
import {takeSnapshot, waitFor} from '../../src/tools/snapshot.js';
import {getToolErrorCode} from '../../src/utils/errorHandling.js';
import {
  createHandlerMocks,
  createMockCDPSession,
  createMockServerConfig,
} from '../mocks.js';
import {html, withMcpContext} from '../utils.js';

describe('snapshot', () => {
  describe('take_snapshot', () => {
    it('does not inspect DOM or add a sensitivity signal without the opt-in', async () => {
      const {page, context, response, args} = createHandlerMocks();
      await takeSnapshot(args).handler({params: {}, page}, response, context);
      sinon.assert.notCalled(page.pptrPage.createCDPSession);
      sinon.assert.notCalled(response.setHasSensitiveFields);
    });

    it('reports innocent-looking password and credential autocomplete controls in a real browser', async () => {
      await withMcpContext(async (_response, context, args) => {
        const page = context.getSelectedMcpPage();
        for (const markup of [
          html`<label>Название<input type="password" /></label>`,
          html`<label>Название<input autocomplete="username" /></label>`,
          html`<label
            >Название<input autocomplete="section-a current-password"
          /></label>`,
          html`<label>Название<input autocomplete="new-password" /></label>`,
          html`<label>Название<input autocomplete="one-time-code" /></label>`,
          html`<input
            type="file"
            aria-label="Сохранить"
          />`,
          html`<div id="shadow"></div
            ><script>
              document
                .querySelector('#shadow')
                .attachShadow({mode: 'closed'}).innerHTML =
                '<input type="password" aria-label="Название">';
            </script>`,
        ]) {
          await page.pptrPage.setContent(markup);
          const response = new McpResponse(createMockServerConfig());
          response.setPage(page);
          await takeSnapshot(args).handler(
            {params: {checkSensitiveFields: true}, page},
            response,
            context,
          );
          const result = await response.handle(context);
          assert.equal(
            'hasSensitiveFields' in result.structuredContent &&
              result.structuredContent.hasSensitiveFields,
            true,
          );
        }
        await page.pptrPage.setContent(
          html`<label>Название<input type="text" /></label>`,
        );
        const response = new McpResponse(createMockServerConfig());
        response.setPage(page);
        await takeSnapshot(args).handler(
          {params: {checkSensitiveFields: true}, page},
          response,
          context,
        );
        const result = await response.handle(context);
        assert.equal(
          'hasSensitiveFields' in result.structuredContent &&
            result.structuredContent.hasSensitiveFields,
          false,
        );
      });
    });

    it('never marks an unresolved frame safe and detaches its temporary CDP session', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const session = createMockCDPSession();
      const frame = {
        id: 'main',
        loaderId: 'loader',
        url: 'https://example.test',
        domainAndRegistry: 'example.test',
        securityOrigin: 'https://example.test',
        mimeType: 'text/html',
        secureContextType: 'Secure',
        crossOriginIsolatedContextType: 'NotIsolated',
        gatedAPIFeatures: [],
      } satisfies Protocol.Page.Frame;
      session.send.withArgs('Page.getFrameTree').resolves({
        frameTree: {
          frame,
          childFrames: [{frame: {...frame, id: 'child', parentId: 'main'}}],
        },
      });
      session.send.withArgs('DOM.performSearch').resolves({
        searchId: 'search',
        resultCount: 0,
      });
      page.pptrPage.createCDPSession.resolves(session);
      await takeSnapshot(args).handler(
        {params: {checkSensitiveFields: true}, page},
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(
        response.setHasSensitiveFields,
        undefined,
      );
      sinon.assert.calledOnce(session.detach);
    });

    it('does not turn a failed DOM inspection into a safe signal', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const session = createMockCDPSession();
      const closed = new Error('Target closed');
      session.send.rejects(closed);
      page.pptrPage.createCDPSession.resolves(session);
      await assert.rejects(
        takeSnapshot(args).handler(
          {params: {checkSensitiveFields: true}, page},
          response,
          context,
        ),
        closed,
      );
      sinon.assert.notCalled(response.setHasSensitiveFields);
      sinon.assert.notCalled(response.includeSnapshot);
      sinon.assert.calledOnce(session.detach);
    });

    it('rejects whitespace-only selectors and trims Puppeteer selectors', () => {
      const {args} = createHandlerMocks();
      const {selector} = takeSnapshot(args).schema;
      assert.strictEqual(selector.safeParse('   ').success, false);
      assert.strictEqual(selector.safeParse('').success, false);
      assert.strictEqual(selector.parse(undefined), undefined);
      assert.strictEqual(
        selector.parse('  ::-p-text(Save)  '),
        '::-p-text(Save)',
      );
    });

    it('includes a snapshot', async () => {
      const {page, context, response, args} = createHandlerMocks();
      await takeSnapshot(args).handler({params: {}, page}, response, context);
      sinon.assert.calledOnceWithExactly(response.includeSnapshot, {
        selector: undefined,
        verbose: false,
        filePath: undefined,
      });
    });

    it('includes a snapshot with parameters', async () => {
      const {page, context, response, args} = createHandlerMocks();
      await takeSnapshot(args).handler(
        {
          params: {
            selector: '#main-nav',
            verbose: true,
            filePath: 'custom/path.txt',
          },
          page,
        },
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(response.includeSnapshot, {
        selector: '#main-nav',
        verbose: true,
        filePath: 'custom/path.txt',
      });
    });
  });

  describe('wait_for', () => {
    it('explains whitespace matching when the wait times out', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const error = new TimeoutError('Timed out after waiting 2000ms');
      page.waitForTextOnPage.rejects(error);

      await assert.rejects(
        waitFor(args).handler(
          {params: {text: ['Order confirmed'], timeout: 2000}, page},
          response,
          context,
        ),
        thrown => {
          assert.ok(thrown instanceof TimeoutError);
          assert.strictEqual(thrown.cause, error);
          assert.equal(getToolErrorCode(thrown), 'WAIT_TIMEOUT');
          assert.match(
            thrown.message,
            /timed out.*Text matching is case-sensitive/,
          );
          assert.match(thrown.message, /shorter distinctive substring/);
          return true;
        },
      );
      sinon.assert.notCalled(response.appendResponseLine);
      sinon.assert.notCalled(response.includeSnapshot);
    });

    for (const structured of [false, true]) {
      it(`keeps timeout advice and WAIT_TIMEOUT in MCP (structured=${structured})`, async () => {
        const {page, context, args} = createHandlerMocks();
        const response = new McpResponse(
          createMockServerConfig({experimentalStructuredContent: structured}),
        );
        const error = new TimeoutError('Timed out after waiting 2000ms');
        page.waitForTextOnPage.rejects(error);
        await assert.rejects(
          waitFor(args).handler(
            {params: {text: ['Order confirmed']}, page},
            response,
            context,
          ),
          thrown => {
            assert.ok(thrown instanceof TimeoutError);
            response.setError(thrown);
            return true;
          },
        );
        const result = await response.handle(context);
        assert.match(
          JSON.stringify(result.content),
          /timed out.*Text matching is case-sensitive/,
        );
        assert.match(
          Reflect.get(result.structuredContent, 'errorMessage'),
          /shorter distinctive substring/,
        );
        assert.equal(
          Reflect.get(result.structuredContent, 'errorCode'),
          'WAIT_TIMEOUT',
        );
        assert.equal(
          Reflect.get(result.structuredContent, 'diagnostic').stage,
          'execution',
        );
      });
    }

    it('preserves newlines and repeated spaces in the wait pattern', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const text = ['Order\n    confirmed', 'Multi   spaced    words'];
      await waitFor(args).handler({params: {text}, page}, response, context);
      sinon.assert.calledOnceWithExactly(page.waitForTextOnPage, text, {
        timeout: undefined,
        visible: undefined,
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        `Element matching one of ${JSON.stringify(text)} found.`,
      );
    });

    it('does not add whitespace advice for non-timeout errors', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const error = new Error('Target closed');
      page.waitForTextOnPage.rejects(error);
      await assert.rejects(
        waitFor(args).handler(
          {params: {text: ['Order confirmed']}, page},
          response,
          context,
        ),
        error,
      );
      sinon.assert.notCalled(response.appendResponseLine);
      sinon.assert.notCalled(response.includeSnapshot);
    });
    it('waits for text and appends response line', async () => {
      const {page, context, response, args} = createHandlerMocks();
      await waitFor(args).handler(
        {params: {text: ['Hello']}, page},
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(page.waitForTextOnPage, ['Hello'], {
        timeout: undefined,
        visible: undefined,
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Element matching one of ["Hello"] found.',
      );
      sinon.assert.calledOnceWithExactly(response.includeSnapshot);
    });

    it('waits for text with timeout', async () => {
      const {page, context, response, args} = createHandlerMocks();
      await waitFor(args).handler(
        {params: {text: ['Complete', 'Error'], timeout: 5000}, page},
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(
        page.waitForTextOnPage,
        ['Complete', 'Error'],
        {timeout: 5000, visible: undefined},
      );
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Element matching one of ["Complete","Error"] found.',
      );
      sinon.assert.calledOnceWithExactly(response.includeSnapshot);
    });

    it('forwards visible:true to the page matcher', async () => {
      const {page, context, response, args} = createHandlerMocks();
      await waitFor(args).handler(
        {params: {text: ['Saved'], timeout: 2000, visible: true}, page},
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(page.waitForTextOnPage, ['Saved'], {
        timeout: 2000,
        visible: true,
      });
    });
  });
});
