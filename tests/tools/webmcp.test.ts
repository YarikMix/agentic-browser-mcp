// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import type {McpPage} from '../../src/McpPage.js';
import {zod} from '../../src/third_party/index.js';
import {formatToolDiagnostic} from '../../src/utils/errorHandling.js';
import {listPages, navigatePage, selectPage} from '../../src/tools/pages.js';
import {executeWebMcpTool} from '../../src/tools/webmcp.js';
import {createHandlerMocks, createMockWebMCPTool} from '../mocks.js';
import {html, withMcpContext} from '../utils.js';

describe('webmcp', () => {
  describe('list_webmcp_tools', () => {
    it('list webmcp tools in navigate_page response', async () => {
      const {page, context, response, args} = createHandlerMocks();
      page.pptrPage.goto.resolves(null);

      await navigatePage(args).handler(
        {
          params: {url: 'data:text/html,<html></html>'},
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(response.setListWebMcpTools);
    });

    it('list webmcp tools in list_pages response', async () => {
      const {context, response, args} = createHandlerMocks();

      await listPages(args).handler({params: {}}, response, context);

      sinon.assert.calledOnceWithExactly(response.setListWebMcpTools);
    });

    it('list webmcp tools in select_page response', async () => {
      const {context, response, args, page} = createHandlerMocks();
      context.getPageById.returns(page);

      await selectPage(args).handler({params: {pageId: 1}}, response, context);

      sinon.assert.calledOnceWithExactly(response.setListWebMcpTools);
    });
  });

  describe('execute_webmcp_tool', () => {
    async function setupWebMcpTool(page: McpPage) {
      await page.pptrPage.setContent(
        html`<form
            toolname="test_tool"
            tooldescription="A test tool"
            toolautosubmit
          ></form
          ><script>
            document.querySelector('form').onsubmit = event => {
              event.preventDefault();
              event.respondWith('hello');
            };
          </script>`,
      );
    }

    it('executes a tool successfully', async () => {
      await withMcpContext(
        async (response, context, args) => {
          const page = context.getSelectedMcpPage();
          const toolsAddedPromise = new Promise(resolve => {
            page.pptrPage.webmcp.once('toolsadded', resolve);
          });
          await setupWebMcpTool(page);

          // Wait for WebMCP tools to be registered and detected by Puppeteer
          await toolsAddedPromise;

          await executeWebMcpTool(args).handler(
            {params: {toolName: 'test_tool', input: {}}, page},
            response,
            context,
          );
          assert.strictEqual(
            response.responseLines[0],
            JSON.stringify({status: 'Completed', output: 'hello'}, null, 2),
          );
        },
        {args: ['--enable-features=WebMCP,DevToolsWebMCPSupport']},
        {categoryExperimentalWebmcp: true},
      );
    });

    it('throws if tool is not found', async () => {
      await withMcpContext(
        async (response, context, args) => {
          await assert.rejects(
            async () => {
              await executeWebMcpTool(args).handler(
                {
                  params: {toolName: 'missing-tool', input: {}},
                  page: context.getSelectedMcpPage(),
                },
                response,
                context,
              );
            },
            {message: /Tool missing-tool not found/},
          );
        },
        {args: ['--enable-features=WebMCP,DevToolsWebMCPSupport']},
        {categoryExperimentalWebmcp: true},
      );
    });

    it('looks up tools via page.getWebMcpTools and throws if not returned', async () => {
      const {page, context, response, args} = createHandlerMocks();
      page.getWebMcpTools.returns([]);

      await assert.rejects(
        executeWebMcpTool(args).handler(
          {
            params: {toolName: 'debug_tool', input: {}},
            page,
          },
          response,
          context,
        ),
        {message: /Tool debug_tool not found/},
      );
      sinon.assert.calledOnceWithExactly(page.getWebMcpTools);
    });

    it('executes a matching tool returned by page.getWebMcpTools', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const tool = createMockWebMCPTool({
        name: 'my_tool',
      });
      tool.execute.resolves({
        id: 'call-1',
        status: 'Completed',
        output: {ok: true},
      });
      page.getWebMcpTools.returns([tool]);
      const controller = new AbortController();

      await executeWebMcpTool(args).handler(
        {
          params: {toolName: 'my_tool', input: {key: 'val'}},
          page,
          signal: controller.signal,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(page.getWebMcpTools);
      sinon.assert.calledOnceWithExactly(
        tool.execute,
        {key: 'val'},
        {signal: controller.signal},
      );
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        JSON.stringify(
          {status: 'Completed', output: {ok: true}, error: undefined},
          null,
          2,
        ),
      );
    });

    it('preserves page exception messages without their stack', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const tool = createMockWebMCPTool({
        name: 'my_tool',
      });
      tool.execute.resolves({
        id: 'call-1',
        status: 'Error',
        exception: {
          type: 'object',
          subtype: 'error',
          className: 'Error',
          description: 'Error: boom\n    at foo (app.js:1:1)',
          objectId: '1',
        },
      });
      page.getWebMcpTools.returns([tool]);

      await assert.rejects(
        executeWebMcpTool(args).handler(
          {params: {toolName: 'my_tool'}, page},
          response,
          context,
        ),
        error => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /WebMCP tool execution failed/);
          const diagnostic = formatToolDiagnostic(error, 'execution').message;
          assert.match(diagnostic, /Cause: Error: boom/);
          assert.doesNotMatch(diagnostic, /app\.js/);
          return true;
        },
      );
      sinon.assert.notCalled(response.appendResponseLine);
    });

    it('preserves errorText without treating the failure as success', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const tool = createMockWebMCPTool({
        name: 'my_tool',
      });
      tool.execute.resolves({
        id: 'call-1',
        status: 'Error',
        errorText: 'Invalid input arguments',
      });
      page.getWebMcpTools.returns([tool]);

      await assert.rejects(
        executeWebMcpTool(args).handler(
          {params: {toolName: 'my_tool'}, page},
          response,
          context,
        ),
        error => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /WebMCP tool execution failed/);
          assert.match(
            formatToolDiagnostic(error, 'execution').message,
            /Cause: Error: Invalid input arguments/,
          );
          return true;
        },
      );
      sinon.assert.notCalled(response.appendResponseLine);
    });

    for (const sample of [
      {
        type: 'string',
        value: 'remote failure',
        message: 'string: remote failure',
      },
      {type: 'number', value: 42, message: 'number: 42'},
      {type: 'boolean', value: false, message: 'boolean: false'},
    ] as const) {
      it(`preserves a thrown ${sample.type} without treating it as success`, async () => {
        const {page, context, response, args} = createHandlerMocks();
        const tool = createMockWebMCPTool({name: 'my_tool'});
        tool.execute.resolves({
          id: 'call-1',
          status: 'Error',
          exception: {
            type: sample.type,
            value: sample.value,
            description: String(sample.value),
          },
        });
        page.getWebMcpTools.returns([tool]);
        await assert.rejects(
          executeWebMcpTool(args).handler(
            {params: {toolName: 'my_tool'}, page},
            response,
            context,
          ),
          error => {
            assert.match(
              formatToolDiagnostic(error, 'execution').message,
              new RegExp(`Cause: ${sample.message}`),
            );
            assert.ok(error instanceof Error);
            assert.equal(error.cause, sample.value);
            return true;
          },
        );
        sinon.assert.notCalled(response.appendResponseLine);
      });
    }

    it('rejects JSON array and invalid JSON input in schema', () => {
      const {args} = createHandlerMocks();
      const schema = zod.object(executeWebMcpTool(args).schema);

      assert.deepStrictEqual(
        schema.safeParse({
          pageId: 1,
          toolName: 'test_tool',
          input: '{"key":"val"}',
        }),
        {
          success: true,
          data: {
            pageId: 1,
            toolName: 'test_tool',
            input: {key: 'val'},
          },
        },
      );

      const arrayResult = schema.safeParse({
        pageId: 1,
        toolName: 'test_tool',
        input: '[]',
      });
      assert.strictEqual(arrayResult.success, false);
      assert.strictEqual(
        arrayResult.error.issues[0].message,
        'invalid_type: Invalid input: expected record, received array',
      );

      const invalidJsonResult = schema.safeParse({
        pageId: 1,
        toolName: 'test_tool',
        input: 'invalid',
      });
      assert.strictEqual(invalidJsonResult.success, false);
      assert.match(
        invalidJsonResult.error.issues[0].message,
        /Unexpected token 'i', "invalid" is not valid JSON/,
      );
    });
  });
});
