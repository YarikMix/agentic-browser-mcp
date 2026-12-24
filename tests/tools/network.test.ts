// Copyright 2025 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {
  getNetworkRequest,
  listNetworkRequests,
} from '../../src/tools/network.js';
import {createHandlerMocks, createMockParsedArguments} from '../mocks.js';

describe('network', () => {
  describe('list_network_requests', () => {
    it('exposes serviceWorkerId only with categoryExtensions', () => {
      assert.ok(
        'serviceWorkerId' in
          listNetworkRequests(
            createMockParsedArguments({categoryExtensions: true}),
          ).schema,
      );
      assert.ok(
        !(
          'serviceWorkerId' in
          listNetworkRequests(createMockParsedArguments()).schema
        ),
      );
    });

    it('forwards serviceWorkerId without reading DevTools data', async () => {
      const {page, context, response, args} = createHandlerMocks({
        categoryExtensions: true,
      });

      await listNetworkRequests(args).handler(
        {params: {serviceWorkerId: 'sw-1', pageSize: 5}, page},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(
        response.setIncludeNetworkRequests,
        true,
        {
          pageSize: 5,
          pageIdx: undefined,
          resourceTypes: undefined,
          serviceWorkerId: 'sw-1',
        },
      );
      sinon.assert.notCalled(page.getDevToolsData);
    });

    it('describes the default preserved navigation history', () => {
      const tool = listNetworkRequests(createMockParsedArguments());
      assert.strictEqual(
        tool.schema.includePreservedRequests.description,
        'Set to true to return the preserved requests over the last 3 navigations.',
      );
    });

    it('describes preserved requests using maxNavigationSaved', () => {
      const tool = listNetworkRequests(
        createMockParsedArguments({maxNavigationSaved: 5}),
      );
      assert.strictEqual(
        tool.schema.includePreservedRequests.description,
        'Set to true to return the preserved requests over the last 5 navigations.',
      );
    });

    it('handles default parameters', async () => {
      const {page, context, response, args} = createHandlerMocks();
      page.getDevToolsData.resolves({});

      await listNetworkRequests(args).handler(
        {params: {}, page},
        response,
        context,
      );

      sinon.assert.calledOnce(page.getDevToolsData);
      sinon.assert.calledOnceWithExactly(response.attachDevToolsData, {});
      sinon.assert.calledOnceWithExactly(
        response.setIncludeNetworkRequests,
        true,
        {
          pageSize: undefined,
          pageIdx: undefined,
          resourceTypes: undefined,
          includePreservedRequests: undefined,
          networkRequestIdInDevToolsUI: undefined,
        },
      );
    });

    it('passes custom filters and pagination options', async () => {
      const {page, context, response, args} = createHandlerMocks();
      page.getDevToolsData.resolves({});

      await listNetworkRequests(args).handler(
        {
          params: {
            pageSize: 25,
            pageIdx: 1,
            resourceTypes: ['xhr', 'fetch'],
            includePreservedRequests: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(
        response.setIncludeNetworkRequests,
        true,
        {
          pageSize: 25,
          pageIdx: 1,
          resourceTypes: ['xhr', 'fetch'],
          includePreservedRequests: true,
          networkRequestIdInDevToolsUI: undefined,
        },
      );
    });

    it('resolves cdpRequestId from DevTools data when present', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const devToolsData = {
        cdpRequestId: 'req-cdp-123',
      };
      page.getDevToolsData.resolves(devToolsData);
      page.resolveCdpRequestId.withArgs('req-cdp-123').returns(42);

      await listNetworkRequests(args).handler(
        {params: {}, page},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(
        response.attachDevToolsData,
        devToolsData,
      );
      sinon.assert.calledOnceWithExactly(
        page.resolveCdpRequestId,
        'req-cdp-123',
      );
      sinon.assert.calledOnceWithExactly(
        response.setIncludeNetworkRequests,
        true,
        {
          pageSize: undefined,
          pageIdx: undefined,
          resourceTypes: undefined,
          includePreservedRequests: undefined,
          networkRequestIdInDevToolsUI: 42,
        },
      );
    });
  });

  describe('get_network_request', () => {
    it('exposes serviceWorkerId only with categoryExtensions', () => {
      assert.ok(
        'serviceWorkerId' in
          getNetworkRequest(
            createMockParsedArguments({categoryExtensions: true}),
          ).schema,
      );
      assert.ok(
        !(
          'serviceWorkerId' in
          getNetworkRequest(createMockParsedArguments()).schema
        ),
      );
    });

    it('forwards serviceWorkerId when reqid is provided', async () => {
      const {page, context, response, args} = createHandlerMocks({
        categoryExtensions: true,
      });

      await getNetworkRequest(args).handler(
        {params: {reqid: 3, serviceWorkerId: 'sw-1'}, page},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(response.attachNetworkRequest, 3, {
        requestFilePath: undefined,
        responseFilePath: undefined,
        serviceWorkerId: 'sw-1',
      });
      sinon.assert.notCalled(page.getDevToolsData);
    });

    it('rejects serviceWorkerId without reqid', async () => {
      const {page, context, response, args} = createHandlerMocks({
        categoryExtensions: true,
      });

      await assert.rejects(
        getNetworkRequest(args).handler(
          {params: {serviceWorkerId: 'sw-1'}, page},
          response,
          context,
        ),
        /reqid is required when serviceWorkerId is set \(got serviceWorkerId=sw-1\)/,
      );

      sinon.assert.notCalled(page.getDevToolsData);
      sinon.assert.notCalled(response.attachNetworkRequest);
    });
    it('attaches request with explicit reqid', async () => {
      const {page, context, response, args} = createHandlerMocks();

      await getNetworkRequest(args).handler(
        {params: {reqid: 10}, page},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(response.attachNetworkRequest, 10, {
        requestFilePath: undefined,
        responseFilePath: undefined,
        serviceWorkerId: undefined,
      });
      sinon.assert.notCalled(page.getDevToolsData);
    });

    it('forwards requestFilePath and responseFilePath when reqid is provided', async () => {
      const {page, context, response, args} = createHandlerMocks();

      await getNetworkRequest(args).handler(
        {
          params: {
            reqid: 10,
            requestFilePath: '/path/req.txt',
            responseFilePath: '/path/res.txt',
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(response.attachNetworkRequest, 10, {
        requestFilePath: '/path/req.txt',
        responseFilePath: '/path/res.txt',
        serviceWorkerId: undefined,
      });
    });

    it('falls back to DevTools selected request when reqid is omitted', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const devToolsData = {
        cdpRequestId: 'req-cdp-selected',
      };
      page.getDevToolsData.resolves(devToolsData);
      page.resolveCdpRequestId.withArgs('req-cdp-selected').returns(99);

      await getNetworkRequest(args).handler(
        {
          params: {
            requestFilePath: '/path/req.txt',
            responseFilePath: '/path/res.txt',
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnce(page.getDevToolsData);
      sinon.assert.calledOnceWithExactly(
        response.attachDevToolsData,
        devToolsData,
      );
      sinon.assert.calledOnceWithExactly(
        page.resolveCdpRequestId,
        'req-cdp-selected',
      );
      sinon.assert.calledOnceWithExactly(response.attachNetworkRequest, 99, {
        requestFilePath: '/path/req.txt',
        responseFilePath: '/path/res.txt',
      });
    });

    it('appends message when reqid is omitted and nothing is selected in DevTools', async () => {
      const {page, context, response, args} = createHandlerMocks();
      page.getDevToolsData.resolves({});

      await getNetworkRequest(args).handler(
        {params: {}, page},
        response,
        context,
      );

      sinon.assert.calledOnce(page.getDevToolsData);
      sinon.assert.calledOnceWithExactly(response.attachDevToolsData, {});
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Nothing is currently selected in the DevTools Network panel.',
      );
      sinon.assert.notCalled(response.attachNetworkRequest);
    });

    it('appends message when DevTools data exists but cdpRequestId cannot be resolved', async () => {
      const {page, context, response, args} = createHandlerMocks();
      page.getDevToolsData.resolves({cdpRequestId: 'unknown-cdp-id'});
      page.resolveCdpRequestId.withArgs('unknown-cdp-id').returns(undefined);

      await getNetworkRequest(args).handler(
        {params: {}, page},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(
        page.resolveCdpRequestId,
        'unknown-cdp-id',
      );
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Nothing is currently selected in the DevTools Network panel.',
      );
      sinon.assert.notCalled(response.attachNetworkRequest);
    });
  });
});
