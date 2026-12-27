// Copyright 2025 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import {describe, it} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import sinon from 'sinon';

import {ClickObservation} from '../../src/ClickDiagnostic.js';
import {McpResponse} from '../../src/McpResponse.js';
import {TextSnapshot} from '../../src/TextSnapshot.js';
import {
  CdpKeyboard,
  TimeoutError,
  type ElementHandle,
} from '../../src/third_party/browser.js';
import {loadBrowser, zod} from '../../src/third_party/index.js';
import {ToolHandler} from '../../src/ToolHandler.js';
import {
  click,
  hover,
  fill,
  drag,
  fillForm,
  uploadFile,
  pressKey,
  clickAt,
  typeText,
} from '../../src/tools/input.js';
import {
  ElementLookupError,
  type ResponseErrorCode,
} from '../../src/tools/ToolDefinition.js';
import {formatToolDiagnostic} from '../../src/utils/errorHandling.js';
import {
  createHandlerMocks,
  createMockDialog,
  createMockElementHandle,
  createMockServerConfig,
} from '../mocks.js';
import {serverHooks} from '../server.js';
import {
  createTempFile,
  html,
  withMcpContext,
  getTextContent,
} from '../utils.js';

describe('input', () => {
  const server = serverHooks();

  it('fill_form preserves nested locator failure', async () => {
    const {args, page, context, response} = createHandlerMocks();
    const {handle, locator} = createMockElementHandle();
    page.getElementByUid.resolves(handle);
    locator.fill.rejects(
      new TypeError('Locator.fill LOG_CANARY', {
        cause: new Error('last-cause'),
      }),
    );
    await assert.rejects(
      fillForm(args).handler(
        {params: {elements: [{uid: 'field', value: 'value'}]}, page},
        response,
        context,
      ),
      error => {
        const message = formatToolDiagnostic(error, 'execution').message;
        assert.match(message, /Locator.fill[\s\S]*last-cause/);
        return true;
      },
    );
    sinon.assert.calledOnce(locator.fill);
  });

  it('click preserves native error without replay', async () => {
    const {args, page, context, response} = createHandlerMocks();
    const {handle} = createMockElementHandle();
    page.getElementByUid.resolves(handle);
    handle.click.rejects(
      new TypeError('native click failure', {
        cause: new Error('last-cause'),
      }),
    );
    await assert.rejects(
      click(args).handler({params: {uid: 'target'}, page}, response, context),
      error => {
        assert.match(
          formatToolDiagnostic(error, 'execution').message,
          /TypeError: native click failure\nCause: Error: last-cause/,
        );
        return true;
      },
    );
    sinon.assert.calledOnce(handle.click);
  });

  describe('typed interaction evidence', () => {
    for (const sample of [
      {name: 'disabled', change: 'disabled', code: 'INTERACTION_UNAVAILABLE'},
      {name: 'hidden', change: 'hidden', code: 'INTERACTION_UNAVAILABLE'},
      {name: 'detached', change: 'detached', code: 'INTERACTION_STALE_UID'},
      {name: 'overlay', change: 'overlay', code: 'INTERACTION_OBSCURED'},
      {
        name: 'overlay after generic failure',
        change: 'overlay',
        code: 'INTERACTION_OBSCURED',
        generic: true,
      },
      {
        name: 'unknown generic failure',
        change: 'descendant',
        code: undefined,
        generic: true,
      },
      {
        name: 'descendant hit',
        change: 'descendant',
        code: 'INTERACTION_TIMEOUT',
      },
      {name: 'empty hit', change: 'empty', code: 'INTERACTION_TIMEOUT'},
      {
        name: 'pointer-events none',
        change: 'pointer',
        code: 'INTERACTION_TIMEOUT',
      },
      {
        name: 'ambiguous geometry',
        change: 'transform',
        code: 'INTERACTION_TIMEOUT',
      },
      {name: 'shadow target', change: 'shadow', code: 'INTERACTION_TIMEOUT'},
      {name: 'iframe target', change: 'frame', code: 'INTERACTION_TIMEOUT'},
      {
        name: 'failed observation',
        change: 'observation',
        code: 'INTERACTION_TIMEOUT',
      },
    ] satisfies Array<{
      name: string;
      change: string;
      code: ResponseErrorCode | undefined;
      generic?: boolean;
    }>) {
      it(`reports observed ${sample.name} without replay`, async () => {
        await withMcpContext(async (response, context, args) => {
          const page = context.getSelectedMcpPage();
          await page.pptrPage.setContent(
            '<button style="position:fixed;left:20px;top:20px;width:100px;height:40px"><span style="display:block;width:100%;height:100%">Target</span></button>',
          );
          using handle = await page.pptrPage.$('button');
          assert.ok(handle);
          await handle.evaluate((node, change) => {
            if (change === 'disabled') {
              node.disabled = true;
            }
            if (change === 'hidden') {
              node.hidden = true;
            }
            if (change === 'detached') {
              node.remove();
            }
            if (change === 'pointer' || change === 'empty') {
              node.style.pointerEvents = 'none';
            }
            if (change === 'empty') {
              document.documentElement.style.pointerEvents = 'none';
            }
            if (change === 'transform') {
              node.style.transform = 'rotate(10deg)';
            }
            if (
              ['overlay', 'pointer', 'transform', 'shadow'].includes(change)
            ) {
              const overlay = document.createElement('div');
              overlay.style.cssText = 'position:fixed;inset:0;z-index:10';
              document.body.append(overlay);
            }
            if (change === 'shadow') {
              const host = document.createElement('div');
              document.body.append(host);
              host.attachShadow({mode: 'open'}).append(node);
            }
          }, sample.change);
          let target: ElementHandle<Element> = handle;
          if (sample.change === 'frame') {
            await page.pptrPage.setContent(
              '<iframe srcdoc="<button>Target</button>"></iframe>',
            );
            const frame = page.pptrPage
              .frames()
              .find(candidate => candidate !== page.pptrPage.mainFrame());
            assert.ok(frame);
            const frameHandle = await frame.$('button');
            assert.ok(frameHandle);
            await frameHandle.evaluate(node => {
              node.style.cssText =
                'position:fixed;left:20px;top:20px;width:100px;height:40px';
              const overlay = document.createElement('div');
              overlay.style.cssText = 'position:fixed;inset:0;z-index:10';
              document.body.append(overlay);
            });
            target = frameHandle;
          }
          if (['transform', 'frame', 'shadow'].includes(sample.change)) {
            const geometry = await target.evaluate(node => {
              const rect = node.getBoundingClientRect();
              const hit = document.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2,
              );
              return {
                foreignHit: Boolean(
                  hit &&
                  !node.contains(hit) &&
                  !hit.contains(node) &&
                  !hit.shadowRoot &&
                  hit.getRootNode() === document,
                ),
                multipleRects: node.getClientRects().length !== 1,
                inViewport:
                  rect.left >= 0 &&
                  rect.top >= 0 &&
                  rect.right <= innerWidth &&
                  rect.bottom <= innerHeight,
                topDocument: window === window.top,
                documentRoot: node.getRootNode() === document,
                transformed: getComputedStyle(node).transform !== 'none',
              };
            });
            assert.deepEqual(geometry, {
              foreignHit: true,
              multipleRects: false,
              inViewport: true,
              topDocument: sample.change !== 'frame',
              documentRoot: sample.change !== 'shadow',
              transformed: sample.change === 'transform',
            });
          }
          const send = sinon
            .stub(target, 'click')
            .rejects(
              sample.generic
                ? new Error('SECRET_NATIVE')
                : new TimeoutError('SECRET_NATIVE'),
            );
          // Ошибку отправки моделируем после успешной подготовки.
          const evaluate = sinon.stub(target, 'evaluate').callThrough();
          evaluate.onFirstCall().resolves(undefined);
          if (sample.change === 'observation') {
            evaluate.onSecondCall().rejects(new Error('SECRET_OBSERVATION'));
          }
          sinon.stub(page, 'getElementByUid').resolves(target);
          const code = sinon.spy(response, 'setErrorCode');
          await assert.rejects(
            click(args).handler(
              {params: {uid: 'fixture'}, page},
              response,
              context,
            ),
          );
          if (sample.code) {
            sinon.assert.calledOnceWithExactly(code, sample.code);
          } else {
            sinon.assert.notCalled(code);
          }
          sinon.assert.calledOnceWithExactly(send, {
            count: 1,
            button: undefined,
          });
        });
      });
    }

    it('preserves timeout when the first inline fragment is empty but a later fragment is visible', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent('<a href="#"><br>Visible target</a>');
        using handle = await page.pptrPage.$('a');
        assert.ok(handle);
        const rects = await handle.evaluate(node =>
          Array.from(node.getClientRects(), rect => ({
            width: rect.width,
            height: rect.height,
          })),
        );
        assert.ok(rects.length > 1);
        assert.equal(rects[0].width, 0);
        assert.ok(
          rects.slice(1).some(rect => rect.width > 0 && rect.height > 0),
        );
        const target: ElementHandle<Element> = handle;
        const send = sinon
          .stub(target, 'click')
          .rejects(new TimeoutError('SECRET_NATIVE'));
        sinon.stub(page, 'getElementByUid').resolves(target);
        const code = sinon.spy(response, 'setErrorCode');
        await assert.rejects(
          click(args).handler(
            {params: {uid: 'fixture'}, page},
            response,
            context,
          ),
        );
        sinon.assert.calledOnceWithExactly(code, 'INTERACTION_TIMEOUT');
        sinon.assert.calledOnceWithExactly(send, {count: 1, button: undefined});
      });
    });

    it('keeps a partially filled form and classifies only the failing field', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          '<input id="first"><input id="second" disabled>',
        );
        using first = await page.pptrPage.$('input#first');
        using second: ElementHandle<Element> | null =
          await page.pptrPage.$('input#second');
        assert.ok(first);
        assert.ok(second);
        const {locator} = createMockElementHandle();
        locator.fill.rejects(new TimeoutError('SECRET_NATIVE'));
        sinon.stub(second, 'asLocator').returns(locator);
        sinon.stub(page, 'getElementByUid').callsFake(async uid => {
          return uid === 'first' ? first : second;
        });
        const code = sinon.spy(response, 'setErrorCode');
        await assert.rejects(
          fillForm(args).handler(
            {
              params: {
                elements: [
                  {uid: 'first', value: 'changed'},
                  {uid: 'second', value: 'SECRET_VALUE'},
                ],
              },
              page,
            },
            response,
            context,
          ),
        );
        assert.equal(
          await page.pptrPage.$eval('input#first', node => node.value),
          'changed',
        );
        sinon.assert.calledOnceWithExactly(code, 'INTERACTION_UNAVAILABLE');
        sinon.assert.calledOnce(locator.fill);
      });
    });

    for (const failing of ['from', 'to']) {
      it(`observes only the failing drag ${failing} handle`, async () => {
        const {args, page, context, response} = createHandlerMocks();
        const from = createMockElementHandle().handle;
        const to = createMockElementHandle().handle;
        page.getElementByUid.withArgs('from').resolves(from);
        page.getElementByUid.withArgs('to').resolves(to);
        from.drag.resolves();
        to.drop.resolves();
        const failed = failing === 'from' ? from : to;
        const other = failing === 'from' ? to : from;
        if (failing === 'from') {
          from.drag.rejects(new TimeoutError('SECRET_NATIVE'));
        } else {
          to.drop.rejects(new TimeoutError('SECRET_NATIVE'));
        }
        failed.evaluate.resolves('INTERACTION_STALE_UID');
        await assert.rejects(
          drag(args).handler(
            {params: {from_uid: 'from', to_uid: 'to'}, page},
            response,
            context,
          ),
        );
        sinon.assert.calledOnceWithExactly(
          response.setErrorCode,
          'INTERACTION_STALE_UID',
        );
        sinon.assert.notCalled(other.evaluate);
        if (failing === 'from') {
          sinon.assert.notCalled(to.drop);
        }
      });
    }

    it('checks the destination too when the drag operation uses both handles', async () => {
      const {args, page, context, response} = createHandlerMocks();
      const from = createMockElementHandle().handle;
      const to = createMockElementHandle().handle;
      page.getElementByUid.withArgs('from').resolves(from);
      page.getElementByUid.withArgs('to').resolves(to);
      from.drag.rejects(new TimeoutError('SECRET_NATIVE'));
      to.evaluate.resolves('INTERACTION_STALE_UID');
      await assert.rejects(
        drag(args).handler(
          {params: {from_uid: 'from', to_uid: 'to'}, page},
          response,
          context,
        ),
      );
      sinon.assert.calledOnceWithExactly(
        response.setErrorCode,
        'INTERACTION_STALE_UID',
      );
      sinon.assert.notCalled(to.drop);
    });

    for (const failure of ['chooser', 'pointer']) {
      it(`does not confuse upload ${failure} timeout with the other operation`, async () => {
        const {args, page, context, response} = createHandlerMocks();
        const {handle, locator} = createMockElementHandle();
        page.getElementByUid.resolves(handle);
        handle.uploadFile.rejects(new Error('SECRET_UPLOAD'));
        if (failure === 'chooser') {
          page.pptrPage.waitForFileChooser.rejects(
            new TimeoutError('SECRET_CHOOSER'),
          );
        } else {
          page.pptrPage.waitForFileChooser.returns(
            Promise.withResolvers<never>().promise,
          );
          locator.click.rejects(new TimeoutError('SECRET_POINTER'));
        }
        await assert.rejects(
          uploadFile(args).handler(
            {params: {uid: 'proxy', filePaths: ['/tmp/SECRET_FILE']}, page},
            response,
            context,
          ),
        );
        if (failure === 'pointer') {
          sinon.assert.calledOnceWithExactly(
            response.setErrorCode,
            'INTERACTION_TIMEOUT',
          );
        } else {
          sinon.assert.notCalled(response.setErrorCode);
        }
        sinon.assert.calledOnce(locator.click);
        sinon.assert.calledOnce(handle.uploadFile);
      });
    }

    for (const interruption of ['cancelled', 'dialog', 'deadline']) {
      it(`keeps ${interruption} observation from replacing the original timeout`, async () => {
        const {args, page, context, response} = createHandlerMocks();
        const {handle} = createMockElementHandle();
        const controller = new AbortController();
        page.getElementByUid.resolves(handle);
        const original = new TimeoutError('SECRET_NATIVE');
        handle.click.rejects(original);
        handle.evaluate.onSecondCall().callsFake(async () => {
          if (interruption === 'cancelled') {
            controller.abort();
          }
          if (interruption === 'dialog') {
            page.getDialog.returns(createMockDialog());
          }
          if (interruption === 'deadline') {
            return await Promise.withResolvers<never>().promise;
          }
          return 'INTERACTION_OBSCURED';
        });
        if (interruption === 'dialog') {
          await click(args).handler(
            {params: {uid: 'fixture'}, page, signal: controller.signal},
            response,
            context,
          );
        } else {
          await assert.rejects(
            click(args).handler(
              {params: {uid: 'fixture'}, page, signal: controller.signal},
              response,
              context,
            ),
            error => {
              assert.ok(error instanceof Error);
              assert.equal(error.cause, original);
              return true;
            },
          );
        }
        if (interruption === 'deadline') {
          sinon.assert.calledOnceWithExactly(
            response.setErrorCode,
            'INTERACTION_TIMEOUT',
          );
        } else {
          sinon.assert.notCalled(response.setErrorCode);
        }
        sinon.assert.calledOnceWithExactly(handle.click, {
          count: 1,
          button: undefined,
        });
      });
    }

    it('never observes element state after successful pointer input', async () => {
      const {args, page, context, response} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 1,
        button: undefined,
      });
      sinon.assert.calledOnce(handle.evaluate);
      sinon.assert.callOrder(handle.evaluate, handle.click);
      sinon.assert.notCalled(response.setErrorCode);
    });

    for (const {name, factory} of [
      {name: 'click', factory: click},
      {name: 'hover', factory: hover},
      {name: 'fill', factory: fill},
      {name: 'fill_form', factory: fillForm},
      {name: 'drag', factory: drag},
      {name: 'upload_file', factory: uploadFile},
    ]) {
      it(`propagates missing snapshot for ${name} input`, async () => {
        await withMcpContext(async (response, context, args) => {
          const page = context.getSelectedMcpPage();
          page.textSnapshot = null;
          const code = sinon.spy(response, 'setErrorCode');
          await assert.rejects(
            factory(args).handler(
              {
                params: {
                  uid: 'foreign',
                  from_uid: 'foreign',
                  to_uid: 'other',
                  value: 'SECRET_VALUE',
                  elements: [{uid: 'foreign', value: 'SECRET_VALUE'}],
                  filePaths: ['/tmp/SECRET_FILE'],
                },
                page,
              },
              response,
              context,
            ),
          );
          sinon.assert.calledOnceWithExactly(code, 'INTERACTION_STALE_UID');
        });
      });
    }

    for (const {name, factory} of [
      {name: 'click_at', factory: clickAt},
      {name: 'type_text', factory: typeText},
      {name: 'press_key', factory: pressKey},
    ]) {
      for (const failure of [
        'input',
        'events',
        'spoof',
        'dialog',
        'cancelled',
      ]) {
        it(`marks only own raw ${name} timeout (${failure})`, async () => {
          const {args, page, context, response} = createHandlerMocks();
          const controller = new AbortController();
          const error =
            failure === 'spoof'
              ? Object.assign(new Error('INTERACTION_TIMEOUT'), {
                  code: 'INTERACTION_TIMEOUT',
                })
              : new TimeoutError('SECRET_NATIVE');
          const fail = async () => {
            if (failure === 'dialog') {
              page.getDialog.returns(createMockDialog());
            }
            if (failure === 'cancelled') {
              controller.abort();
            }
            throw error;
          };
          page.pptrPage.mouse.click.callsFake(fail);
          const keyboard = sinon.createStubInstance(CdpKeyboard);
          keyboard.type.callsFake(fail);
          keyboard.press.callsFake(fail);
          Object.defineProperty(page.pptrPage, 'keyboard', {value: keyboard});
          if (failure === 'events') {
            page.waitForEventsAfterAction.rejects(error);
          }
          const result = factory(args).handler(
            {
              params: {x: 1, y: 1, text: 'SECRET_VALUE', key: ['Enter']},
              page,
              signal: controller.signal,
            },
            response,
            context,
          );
          if (failure === 'dialog') {
            await result;
          } else {
            await assert.rejects(result);
          }
          if (failure === 'input') {
            sinon.assert.calledOnceWithExactly(
              response.setErrorCode,
              'INTERACTION_TIMEOUT',
            );
          } else {
            sinon.assert.notCalled(response.setErrorCode);
          }
          sinon.assert.notCalled(page.getElementByUid);
        });
      }
    }
  });

  describe('click', () => {
    for (const interruption of ['cancel', 'dialog', 'timeout']) {
      it(`never sends a late click after ${interruption} during preparation`, async () => {
        const {page, context, response, args} = createHandlerMocks();
        const {handle} = createMockElementHandle();
        const controller = new AbortController();
        const pending = Promise.withResolvers<undefined>();
        if (interruption === 'dialog') {
          page.waitForEventsAfterAction.callsFake(async action => {
            await action(controller.signal);
            return {};
          });
        }
        page.getElementByUid.resolves(handle);
        page.pptrPage.getDefaultTimeout.returns(100);
        handle.evaluate.onFirstCall().callsFake(async () => {
          if (interruption === 'dialog') {
            page.getDialog.returns(createMockDialog());
          }
          if (interruption !== 'timeout') {
            controller.abort();
          }
          return await pending.promise;
        });
        await assert.rejects(
          click(args).handler(
            {
              params: {uid: 'fixture'},
              page,
              signal: interruption === 'cancel' ? controller.signal : undefined,
            },
            response,
            context,
          ),
        );
        pending.resolve(undefined);
        await setImmediate();
        sinon.assert.notCalled(handle.click);
        sinon.assert.notCalled(response.appendResponseLine);
        if (interruption === 'timeout') {
          sinon.assert.calledOnceWithExactly(
            response.setErrorCode,
            'INTERACTION_TIMEOUT',
          );
        } else {
          sinon.assert.notCalled(response.setErrorCode);
        }
        sinon.assert.calledOnceWithMatch(response.setClickDiagnostic, {
          stage: 'preparation',
          dispatch: 'not-sent',
          delivery: 'unknown',
        });
      });
    }

    it('does not let an unavailable ownership revision suppress native input', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      context.getNavigationOwnershipRevision.resolves(undefined);
      page.getElementByUid.resolves(handle);
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 1,
        button: undefined,
      });
      sinon.assert.calledOnceWithMatch(response.setClickDiagnostic, {
        dispatch: 'returned',
      });
    });

    for (const phase of ['prepare', 'arm']) {
      it(`keeps delayed diagnostic ${phase} within the original click deadline`, async () => {
        await loadBrowser();
        const {page, context, response, args} = createHandlerMocks();
        const {handle} = createMockElementHandle();
        const clock = sinon.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        });
        const observation = new ClickObservation({count: 1});
        const pending = Promise.withResolvers<void>();
        const prepare = sinon.stub(observation, 'prepare').resolves();
        const arm = sinon.stub(observation, 'arm').resolves();
        if (phase === 'prepare') {
          prepare.returns(pending.promise);
        } else {
          arm.returns(pending.promise);
        }
        page.beginClick.returns(observation);
        page.getElementByUid.resolves(handle);
        page.pptrPage.getDefaultTimeout.returns(100);
        const ready = Promise.withResolvers<undefined>();
        handle.evaluate.returns(ready.promise);
        let sentAtMs: number | undefined;
        handle.click.callsFake(async () => {
          sentAtMs = performance.now();
        });
        const failure = sinon.spy();
        const action = click(args)
          .handler({params: {uid: 'fixture'}, page}, response, context)
          .catch(failure);
        try {
          await clock.tickAsync(30);
          ready.resolve(undefined);
          await clock.tickAsync(69);
          sinon.assert.notCalled(handle.click);
          await clock.tickAsync(1);
          sinon.assert.calledOnceWithExactly(handle.click, {
            count: 1,
            button: undefined,
          });
          assert.equal(sentAtMs, 100);
          await action;
          sinon.assert.notCalled(failure);
          sinon.assert.notCalled(response.setErrorCode);
          sinon.assert.calledOnceWithMatch(response.setClickDiagnostic, {
            dispatch: 'returned',
            delivery: 'unknown',
            incomplete: true,
          });
          pending.resolve();
          await clock.tickAsync(0);
          if (phase === 'prepare') {
            sinon.assert.notCalled(arm);
          } else {
            sinon.assert.calledOnce(arm);
          }
          sinon.assert.calledOnce(handle.click);
          assert.equal(clock.countTimers(), 0);
        } finally {
          ready.resolve(undefined);
          pending.resolve();
          try {
            await clock.tickAsync(0);
            await action;
          } finally {
            clock.restore();
          }
        }
      });
    }

    it('keeps a pending native click guarded past the preparation deadline', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const finish = Promise.withResolvers<void>();
      page.pptrPage.getDefaultTimeout.returns(100);
      page.getElementByUid.resolves(handle);
      handle.click.returns(finish.promise);
      const settled = sinon.spy();
      const action = click(args)
        .handler({params: {uid: 'fixture'}, page}, response, context)
        .then(settled, settled);
      await clock.tickAsync(101);
      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 1,
        button: undefined,
      });
      sinon.assert.notCalled(settled);
      finish.resolve();
      await action;
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Native click input returned',
      );
    });

    it('does not replay and preserves a rejected native click', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      handle.click.rejects(
        new Error('Node is covered by <div#SECRET_OVERLAY>'),
      );
      await assert.rejects(
        click(args).handler(
          {params: {uid: 'fixture'}, page},
          response,
          context,
        ),
        error => {
          assert.match(
            formatToolDiagnostic(error, 'execution').message,
            /SECRET_OVERLAY/,
          );
          return true;
        },
      );
      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 1,
        button: undefined,
      });
      sinon.assert.notCalled(response.setErrorCode);
      sinon.assert.notCalled(response.appendResponseLine);
    });

    it('allows a descendant and an associated label without scrolling', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(html`
          <style>
            body {
              height: 200vh;
            }
            button,
            input,
            label {
              position: absolute;
              top: 70vh;
              width: 120px;
              height: 40px;
              margin: 0;
            }
            input,
            label {
              left: 160px;
            }
          </style>
          <button onclick="document.body.dataset.trusted = event.isTrusted">
            <span style="display:block">Create</span>
          </button>
          <input
            type="checkbox"
            id="accept"
          />
          <label for="accept">Accept</label>
        `);
        for (const role of ['button', 'checkbox']) {
          page.textSnapshot = await TextSnapshot.create(page);
          const node = [...page.textSnapshot.idToNode.values()].find(
            candidate => candidate.role === role,
          );
          assert.ok(node);
          await click(args).handler(
            {params: {uid: node.id}, page},
            response,
            context,
          );
        }
        assert.deepEqual(
          await page.pptrPage.evaluate(() => [
            document.body.dataset.trusted,
            document.querySelector('input')?.checked,
            scrollY,
          ]),
          ['true', true, 0],
        );
      });
    });

    for (const cover of ['transient', 'persistent', 'replacement']) {
      it(`handles a ${cover} cover in a background page without replay`, async () => {
        await withMcpContext(async (response, context, args) => {
          const page = await context.newPage(true);
          await page.settleFocusEmulation();
          const pptrPage = page.pptrPage;
          await pptrPage.setContent(html`
            <style>
              body {
                height: 250vh;
              }
              button,
              aside {
                position: absolute;
                top: 75vh;
                left: 24px;
                width: 160px;
                height: 44px;
              }
              aside {
                z-index: 1;
                background: silver;
              }
            </style>
            <button id="target">Create</button>
            <aside id="SECRET_OVERLAY">Loading</aside>
          `);
          await pptrPage.evaluate(mode => {
            for (const type of ['pointerdown', 'click']) {
              document.addEventListener(type, event => {
                if (event.target instanceof Element) {
                  const {dataset} = document.body;
                  dataset.events =
                    (dataset.events ?? '') +
                    `${event.target.id}:${type}:${event.isTrusted};`;
                }
              });
            }
            if (mode !== 'persistent') {
              window.addEventListener(
                'scroll',
                () => {
                  requestAnimationFrame(() => {
                    const button = document.querySelector('button');
                    if (mode === 'replacement' && button) {
                      button.replaceWith(button.cloneNode(true));
                    }
                    document.querySelector('aside')?.remove();
                  });
                },
                {once: true},
              );
            }
          }, cover);
          page.textSnapshot = await TextSnapshot.create(page);
          const button = [...page.textSnapshot.idToNode.values()].find(
            node => node.role === 'button',
          );
          assert.ok(button);
          pptrPage.setDefaultTimeout(cover === 'persistent' ? 500 : 3000);
          const code = sinon.spy(response, 'setErrorCode');
          const action = click(args).handler(
            {params: {uid: button.id}, page},
            response,
            context,
          );
          if (cover === 'transient') {
            await action;
            sinon.assert.notCalled(code);
          } else {
            await assert.rejects(action, error => {
              assert.doesNotMatch(String(error), /SECRET_OVERLAY/);
              return true;
            });
            sinon.assert.calledOnceWithExactly(
              code,
              cover === 'persistent'
                ? 'INTERACTION_OBSCURED'
                : 'INTERACTION_STALE_UID',
            );
          }
          assert.strictEqual(
            await pptrPage.evaluate(() => document.body.dataset.events ?? ''),
            cover === 'transient'
              ? 'target:pointerdown:true;target:click:true;'
              : '',
          );
        });
      });
    }

    describe('backgroundPopupUrl', () => {
      const expected = 'https://preview.test/pipelines/new';

      it('exposes the explicit destination constraint in the click schema', () => {
        const {args} = createHandlerMocks();
        const schema = zod.strictObject(click(args).schema);
        assert.equal(
          schema.safeParse({
            pageId: 1,
            uid: '1_1',
            backgroundPopupUrl: expected,
          }).success,
          true,
        );
        for (const backgroundPopupUrl of [
          '/pipelines/new',
          'javascript:alert(1)',
          'https://user:secret@preview.test/pipelines/new',
          `${expected}?token=secret`,
          `${expected}#secret`,
          `${expected}?`,
          `${expected}#`,
        ]) {
          assert.equal(
            schema.safeParse({pageId: 1, uid: '1_1', backgroundPopupUrl})
              .success,
            false,
          );
        }
      });

      it('preserves only pre-action typed lookup evidence through real popup capture', async () => {
        await withMcpContext(async (response, context, args) => {
          const page = context.getSelectedMcpPage();
          await page.pptrPage.setContent('<button>Preview</button>');
          const opened = sinon.spy(context, 'openBackgroundPopup');
          const capture = sinon.spy(page, 'capturePopupClick');
          const lookup = sinon.spy(page, 'getElementByUid');
          const code = sinon.spy(response, 'setErrorCode');
          for (const failure of ['snapshot', 'uid', 'handle']) {
            let uid = 'foreign';
            let expectedCode: ResponseErrorCode = 'INTERACTION_STALE_UID';
            if (failure === 'snapshot') {
              page.textSnapshot = null;
            } else {
              page.textSnapshot = await TextSnapshot.create(page);
              if (failure === 'handle') {
                const button = [...page.textSnapshot.idToNode.values()].find(
                  node => node.role === 'button',
                );
                assert.ok(button);
                sinon.stub(button, 'elementHandle').resolves(null);
                uid = button.id;
                expectedCode = 'INTERACTION_UNAVAILABLE';
              }
            }
            await assert.rejects(
              click(args).handler(
                {params: {uid, backgroundPopupUrl: expected}, page},
                response,
                context,
              ),
              error => {
                assert.ok(error instanceof ElementLookupError);
                assert.equal(error.code, expectedCode);
                return true;
              },
            );
            sinon.assert.calledWithExactly(lookup.lastCall, uid);
            sinon.assert.calledWithExactly(code.lastCall, expectedCode);
          }
          sinon.assert.calledThrice(capture);
          sinon.assert.calledThrice(lookup);
          sinon.assert.calledThrice(code);
          sinon.assert.notCalled(opened);
        });
      });

      it('captures once without pointer input, selection or adoption', async () => {
        const {args, page, context, response} = createHandlerMocks();
        page.capturePopupClick.resolves(`${expected}?ref=branch&var=x%2By`);
        context.openBackgroundPopup.resolves(42);
        await click(args).handler(
          {
            params: {
              uid: '1_1',
              backgroundPopupUrl: expected,
              includeSnapshot: true,
            },
            page,
          },
          response,
          context,
        );
        sinon.assert.notCalled(response.setClickDiagnostic);
        sinon.assert.notCalled(page.beginClick);
        sinon.assert.calledOnceWithExactly(page.capturePopupClick, '1_1');
        sinon.assert.calledOnceWithExactly(
          context.openBackgroundPopup,
          page.id,
          `${expected}?ref=branch&var=x%2By`,
          expected,
        );
        sinon.assert.notCalled(page.getElementByUid);
        sinon.assert.notCalled(page.waitForEventsAfterAction);
        sinon.assert.notCalled(context.selectPage);
        sinon.assert.notCalled(context.newPage);
        sinon.assert.calledOnceWithExactly(
          response.appendResponseLine,
          'Opened background popup as page 42 (unowned; not selected).',
        );
        sinon.assert.calledOnce(response.includeSnapshot);
      });

      it('rejects incompatible activation and disabled evaluation before dispatch', async () => {
        for (const options of [{dblClick: true}, {button: 'right'}]) {
          const {args, page, context, response} = createHandlerMocks();
          await assert.rejects(
            click(args).handler(
              {
                params: {uid: '1_1', backgroundPopupUrl: expected, ...options},
                page,
              },
              response,
              context,
            ),
            /single left/i,
          );
          sinon.assert.notCalled(page.capturePopupClick);
          sinon.assert.notCalled(page.getElementByUid);
          sinon.assert.notCalled(context.openBackgroundPopup);
        }
        const {args, page, context, response} = createHandlerMocks({
          javascriptEvaluation: false,
        });
        await assert.rejects(
          click(args).handler(
            {params: {uid: '1_1', backgroundPopupUrl: expected}, page},
            response,
            context,
          ),
          /JavaScript evaluation/i,
        );
        sinon.assert.notCalled(page.capturePopupClick);
        sinon.assert.notCalled(page.getElementByUid);
      });

      it('never falls back or reports success after capture fails', async () => {
        const {args, page, context, response} = createHandlerMocks();
        page.capturePopupClick.rejects(new Error('Unsupported popup action'));
        await assert.rejects(
          click(args).handler(
            {params: {uid: '1_1', backgroundPopupUrl: expected}, page},
            response,
            context,
          ),
          /Unsupported popup action/,
        );
        sinon.assert.calledOnceWithExactly(page.capturePopupClick, '1_1');
        sinon.assert.notCalled(page.getElementByUid);
        sinon.assert.notCalled(context.openBackgroundPopup);
        sinon.assert.notCalled(response.appendResponseLine);
      });

      it('sends one initial GET with the generated query and keeps ownership separate', async () => {
        const requests: string[] = [];
        server.addRoute('/preview?ref=branch&var=x%2By', (req, res) => {
          requests.push(`${req.method} ${req.url}`);
          res.writeHead(302, {Location: '/landing'});
          res.end();
        });
        server.addHtmlRoute('/landing', '<h1>Prefilled form</h1>');
        server.addHtmlRoute(
          '/runner',
          html`<form>
              <input
                name="ref"
                value="branch"
              />
              <input
                name="var"
                value="x+y"
              />
              <button>Preview</button>
            </form>
            <script>
              document
                .querySelector('form')
                .addEventListener('submit', event => {
                  event.preventDefault();
                  const query = new URLSearchParams(new FormData(event.target));
                  window.open('/preview?' + query, '_blank');
                });
            </script>`,
        );
        await withMcpContext(async (response, context, args) => {
          const source = context.getSelectedMcpPage();
          await source.pptrPage.goto(server.getRoute('/runner'));
          source.textSnapshot = await TextSnapshot.create(source);
          const button = [...source.textSnapshot.idToNode.values()].find(
            node => node.role === 'button',
          );
          assert.ok(button);
          const owner = await context.getPageOwnership(source.id);
          await context.withOwnedPage(source.id, () =>
            click(args).handler(
              {
                params: {
                  uid: button.id,
                  backgroundPopupUrl: `${server.baseUrl}/preview`,
                },
                page: source,
              },
              response,
              context,
            ),
          );
          assert.deepEqual(requests, ['GET /preview?ref=branch&var=x%2By']);
          assert.equal(context.getSelectedMcpPage(), source);
          assert.deepEqual(await context.getPageOwnership(source.id), owner);
          const destination = context.getPages().find(page => page !== source);
          assert.ok(destination);
          assert.equal(destination.url(), server.getRoute('/landing'));
          assert.equal(
            destination.target.browserContext(),
            source.target.browserContext(),
          );
          assert.equal(
            (await context.getPageOwnership(destination.id)).state,
            'unowned',
          );
          await assert.rejects(
            context.withOwnedPage(destination.id, async () => {}),
            /TAB_UNOWNED/,
          );
          assert.equal(
            response.responseLines.join('\n').includes('ref=branch'),
            false,
          );
          const nativePopup = context.browser.waitForTarget(
            target => target.opener() === source.target,
            {timeout: 2000},
          );
          await click(args).handler(
            {params: {uid: button.id}, page: source},
            response,
            context,
          );
          assert.ok(await nativePopup);
        });
      });

      it('denies an unowned source before its page action', async () => {
        await withMcpContext(
          async (_response, context, args) => {
            const source = context.getSelectedMcpPage();
            const capture = sinon.spy(source, 'capturePopupClick');
            const handler = new ToolHandler(
              click(args),
              createMockServerConfig(args),
              async () => context,
              () => {},
            );
            const result = await handler.handle({
              pageId: source.id,
              uid: '1_1',
              backgroundPopupUrl: expected,
            });
            assert.equal(result.isError, true);
            assert.match(getTextContent(result.content[0]), /TAB_UNOWNED/);
            sinon.assert.notCalled(capture);
          },
          {initialPageOwnership: 'unowned'},
        );
      });
    });

    it('clicks', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<button onclick="this.innerText = 'clicked';">test</button>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await click(args).handler(
          {
            params: {
              uid: '1_1',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Native click input returned',
        );
        assert.ok(response.includeSnapshot);
        assert.ok(await page.$('text/clicked'));
      });
    });
    it('double clicks', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<button ondblclick="this.innerText = 'dblclicked';"
            >test</button
          >`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await click(args).handler(
          {
            params: {
              uid: '1_1',
              dblClick: true,
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Native click input returned',
        );
        assert.ok(response.includeSnapshot);
        assert.ok(await page.$('text/dblclicked'));
      });
    });
    it('right clicks', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<button
            oncontextmenu="event.preventDefault(); this.innerText = 'ctx ' + event.button + ' ' + event.isTrusted"
            >test</button
          >`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await click(args).handler(
          {
            params: {
              uid: '1_1',
              button: 'right',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Native click input returned',
        );
        assert.ok(await page.$('text/ctx 2 true'));
      });
    });
    it('waits for navigation', async () => {
      const resolveNavigation = Promise.withResolvers<void>();
      server.addHtmlRoute(
        '/link',
        html`<a href="/navigated">Navigate page</a>`,
      );
      server.addRoute('/navigated', async (_req, res) => {
        await resolveNavigation.promise;
        res.write(html`<main>I was navigated</main>`);
        res.end();
      });

      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.goto(server.getRoute('/link'));
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        const clickPromise = click(args).handler(
          {
            params: {
              uid: '1_1',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        const [t1, t2] = await Promise.all([
          clickPromise.then(() => Date.now()),
          new Promise<number>(res => {
            setTimeout(() => {
              resolveNavigation.resolve();
              res(Date.now());
            }, 300);
          }),
        ]);

        assert(t1 > t2, 'Waited for navigation');
      });
    });

    it('reports the new URL when click triggers a navigation', async () => {
      server.addHtmlRoute(
        '/start',
        html`<a href="/after-click">Navigate page</a>`,
      );
      server.addHtmlRoute('/after-click', html`<main>arrived</main>`);

      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.goto(server.getRoute('/start'));
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await click(args).handler(
          {
            params: {
              uid: '1_2',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        const result = await response.handle(context);
        const textContent = getTextContent(result.content[0]);
        const expectedUrl = server.getRoute('/after-click');
        assert.ok(
          textContent.includes(`Page navigated to ${expectedUrl}.`),
          `Expected response to mention navigation to ${expectedUrl}, got: ${textContent}`,
        );
      });
    });

    it('does not report navigation when click does not navigate', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<button onclick="this.innerText = 'clicked';">test</button>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await click(args).handler(
          {
            params: {
              uid: '1_1',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        const result = await response.handle(context);
        const textContent = getTextContent(result.content[0]);
        assert.ok(
          !textContent.includes('Page navigated to '),
          `Did not expect a navigation line, got: ${textContent}`,
        );
      });
    });

    it('waits for stable DOM', async () => {
      server.addHtmlRoute(
        '/unstable',
        html`
          <button>Click to change to see time</button>
          <script>
            const button = document.querySelector('button');
            button.addEventListener('click', () => {
              setTimeout(() => {
                button.textContent = Date.now();
              }, 50);
            });
          </script>
        `,
      );
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.goto(server.getRoute('/unstable'));
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        const handlerResolveTime = await click(args)
          .handler(
            {
              params: {
                uid: '1_1',
              },
              page: context.getSelectedMcpPage(),
            },
            response,
            context,
          )
          .then(() => Date.now());
        const buttonChangeTime = await page.evaluate(() => {
          const button = document.querySelector('button');
          return Number(button?.textContent);
        });

        assert(handlerResolveTime > buttonChangeTime, 'Waited for navigation');
      });
    });

    it('does not include snapshot by default', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);

      await click(args).handler(
        {
          params: {
            uid: '1_1',
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(page.getElementByUid, '1_1');
      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 1,
        button: undefined,
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Native click input returned',
      );
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('includes snapshot if includeSnapshot is true', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);

      await click(args).handler(
        {
          params: {
            uid: '1_1',
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(page.getElementByUid, '1_1');
      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 1,
        button: undefined,
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Native click input returned',
      );
      sinon.assert.calledOnce(response.includeSnapshot);
    });

    it('selects a collapsed native select option by option uid', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<select onchange="document.body.dataset.selected = this.value">
            <option value="v1">one</option>
            <option value="v2">two</option>
          </select>`,
        );
        const mcpPage = context.getSelectedMcpPage();
        mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
        const optionNode = [...mcpPage.textSnapshot.idToNode.values()].find(
          node => node.role === 'option' && node.name === 'two',
        );
        assert.ok(optionNode);

        await click(args).handler(
          {
            params: {
              uid: optionNode.id,
            },
            page: mcpPage,
          },
          response,
          context,
        );

        assert.strictEqual(
          response.responseLines[0],
          'Successfully clicked on the element',
        );
        assert.equal(response.clickDiagnostic, undefined);
        assert.deepStrictEqual(
          await page.evaluate(() => {
            const select = document.querySelector('select');
            return {
              selectedValue: select?.value,
              changeEventValue: document.body.dataset.selected,
            };
          }),
          {
            selectedValue: 'v2',
            changeEventValue: 'v2',
          },
        );
      });
    });

    it('selects a collapsed native optgroup option by option uid', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<select onchange="document.body.dataset.selected = this.value">
            <optgroup label="Numbers">
              <option value="v1">one</option>
              <option value="v2">two</option>
            </optgroup>
          </select>`,
        );
        const mcpPage = context.getSelectedMcpPage();
        mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
        const optionNode = [...mcpPage.textSnapshot.idToNode.values()].find(
          node => node.role === 'option' && node.name === 'two',
        );
        assert.ok(optionNode);

        await click(args).handler(
          {
            params: {
              uid: optionNode.id,
            },
            page: mcpPage,
          },
          response,
          context,
        );

        assert.strictEqual(
          response.responseLines[0],
          'Successfully clicked on the element',
        );
        assert.equal(response.clickDiagnostic, undefined);
        assert.deepStrictEqual(
          await page.evaluate(() => {
            const select = document.querySelector('select');
            return {
              selectedValue: select?.value,
              changeEventValue: document.body.dataset.selected,
            };
          }),
          {
            selectedValue: 'v2',
            changeEventValue: 'v2',
          },
        );
      });
    });

    it('right click on a native option does not select it', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<select
            size="2"
            onchange="document.body.dataset.selected = this.value"
          >
            <option
              value="v1"
              selected
              >one</option
            >
            <option value="v2">two</option>
          </select>`,
        );
        const mcpPage = context.getSelectedMcpPage();
        mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
        const optionNode = [...mcpPage.textSnapshot.idToNode.values()].find(
          node => node.role === 'option' && node.name === 'two',
        );
        assert.ok(optionNode);

        await click(args).handler(
          {
            params: {
              uid: optionNode.id,
              button: 'right',
            },
            page: mcpPage,
          },
          response,
          context,
        );

        assert.deepStrictEqual(
          await page.evaluate(() => {
            const select = document.querySelector('select');
            return {
              selectedValue: select?.value,
              changeEventValue: document.body.dataset.selected,
            };
          }),
          {selectedValue: 'v1'},
        );
      });
    });

    it('clicks custom ARIA option elements through the normal click path', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<div role="listbox">
            <div
              role="option"
              tabindex="0"
              onclick="document.body.dataset.clicked = this.textContent.trim()"
            >
              custom two
            </div>
          </div>`,
        );
        const mcpPage = context.getSelectedMcpPage();
        mcpPage.textSnapshot = await TextSnapshot.create(mcpPage);
        const optionNode = [...mcpPage.textSnapshot.idToNode.values()].find(
          node => node.role === 'option' && node.name === 'custom two',
        );
        assert.ok(optionNode);

        await click(args).handler(
          {
            params: {
              uid: optionNode.id,
            },
            page: mcpPage,
          },
          response,
          context,
        );

        assert.strictEqual(
          response.responseLines[0],
          'Native click input returned',
        );
        assert.strictEqual(
          await page.evaluate(() => document.body.dataset.clicked),
          'custom two',
        );
      });
    });

    it('does not fail when the click opens a dialog', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      handle.click.rejects(new Error('Timed out'));
      page.getDialog.returns(createMockDialog({message: 'Are you sure?'}));

      await click(args).handler(
        {
          params: {
            uid: '1_1',
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Native click input was attempted; a dialog interrupted the action',
      );
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('does not fail when the double click opens a dialog', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      handle.click.rejects(new Error('Timed out'));
      page.getDialog.returns(createMockDialog({message: 'Are you sure?'}));

      await click(args).handler(
        {
          params: {
            uid: '1_1',
            dblClick: true,
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Native click input was attempted; a dialog interrupted the action',
      );
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('left button behaves like default', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);

      await click(args).handler(
        {
          params: {
            uid: '1_1',
            button: 'left',
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 1,
        button: 'left',
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Native click input returned',
      );
    });

    it('double right clicks', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);

      await click(args).handler(
        {
          params: {
            uid: '1_1',
            dblClick: true,
            button: 'right',
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 2,
        button: 'right',
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Native click input returned',
      );
    });

    it('does not fail when the right click opens a dialog', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      handle.click.rejects(new Error('Timed out'));
      page.getDialog.returns(createMockDialog({message: 'Are you sure?'}));

      await click(args).handler(
        {
          params: {
            uid: '1_1',
            button: 'right',
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 1,
        button: 'right',
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Native click input was attempted; a dialog interrupted the action',
      );
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('rejects unknown button', () => {
      const {args} = createHandlerMocks();
      assert.strictEqual(
        zod.object(click(args).schema).safeParse({uid: '1_1', button: 'middle'})
          .success,
        false,
      );
    });
  });

  describe('hover', () => {
    it('hovers', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle, locator} = createMockElementHandle();
      page.getElementByUid.resolves(handle);

      await hover(args).handler(
        {
          params: {
            uid: '1_1',
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(page.getElementByUid, '1_1');
      sinon.assert.calledOnceWithMatch(
        locator.hover,
        sinon.match({
          signal: sinon.match.instanceOf(AbortSignal),
        }),
      );
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Successfully hovered over the element',
      );
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('includes snapshot if includeSnapshot is true', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle, locator} = createMockElementHandle();
      page.getElementByUid.resolves(handle);

      await hover(args).handler(
        {
          params: {
            uid: '1_1',
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(page.getElementByUid, '1_1');
      sinon.assert.calledOnceWithMatch(
        locator.hover,
        sinon.match({
          signal: sinon.match.instanceOf(AbortSignal),
        }),
      );
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Successfully hovered over the element',
      );
      sinon.assert.calledOnce(response.includeSnapshot);
    });

    it('does not fail when the hover opens a dialog', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle, locator} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      locator.hover.rejects(new Error('Timed out'));
      page.getDialog.returns(createMockDialog({message: 'Hovered!'}));

      await hover(args).handler(
        {
          params: {
            uid: '1_1',
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'The element was hovered and it opened a dialog.',
      );
      sinon.assert.notCalled(response.includeSnapshot);
    });
  });

  describe('click_at', () => {
    it('clicks at coordinates', async () => {
      const {page, context, response, args} = createHandlerMocks();
      await clickAt(args).handler(
        {
          params: {
            x: 50,
            y: 50,
          },
          page,
        },
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(page.pptrPage.mouse.click, 50, 50, {
        count: 1,
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Successfully clicked at the coordinates',
      );
      sinon.assert.notCalled(response.setClickDiagnostic);
      sinon.assert.notCalled(page.beginClick);
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('double clicks at coordinates', async () => {
      const {page, context, response, args} = createHandlerMocks();
      await clickAt(args).handler(
        {
          params: {
            x: 50,
            y: 50,
            dblClick: true,
          },
          page,
        },
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(page.pptrPage.mouse.click, 50, 50, {
        count: 2,
      });
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Successfully double clicked at the coordinates',
      );
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('includes snapshot if includeSnapshot is true', async () => {
      const {page, context, response, args} = createHandlerMocks();
      await clickAt(args).handler(
        {
          params: {
            x: 50,
            y: 50,
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(page.pptrPage.mouse.click, 50, 50, {
        count: 1,
      });
      sinon.assert.calledOnce(response.includeSnapshot);
    });

    it('right clicks at coordinates', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<div
            style="width: 100px; height: 100px; background: red;"
            oncontextmenu="event.preventDefault(); this.innerText = 'ctx ' + event.button + ' ' + event.isTrusted"
          ></div>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await clickAt(args).handler(
          {
            params: {
              x: 50,
              y: 50,
              button: 'right',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Successfully right clicked at the coordinates',
        );
        assert.ok(await page.$('text/ctx 2 true'));
      });
    });
    it('returns when the click opens a dialog', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          html`<button
            style="position: fixed; left: 0; top: 0; width: 100px; height: 100px;"
            onclick="alert('clicked')"
            >alert</button
          >`,
        );
        await clickAt(args).handler(
          {params: {x: 50, y: 50}, page},
          response,
          context,
        );
        assert.deepStrictEqual(response.responseLines, [
          'The click at the coordinates opened a dialog.',
        ]);
        assert.strictEqual(page.getDialog()?.message(), 'clicked');
        await page.getDialog()?.dismiss();
      });
    });
  });

  describe('fill', () => {
    it('fills out an input', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(html`<input />`);
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await fill(args).handler(
          {
            params: {
              uid: '1_1',
              value: 'test',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Successfully filled out the element',
        );
        assert.ok(response.includeSnapshot);
        assert.ok(await page.$('text/test'));
      });
    });

    it('fills out a select by text', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<select
            ><option value="v1">one</option
            ><option value="v2">two</option></select
          >`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await fill(args).handler(
          {
            params: {
              uid: '1_1',
              value: 'two',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Successfully filled out the element',
        );
        assert.ok(response.includeSnapshot);
        const selectedValue = await page.evaluate(
          () => document.querySelector('select')?.value,
        );
        assert.strictEqual(selectedValue, 'v2');
      });
    });

    it('reports why filling out a select failed', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<select
            ><option value="v1">one</option
            ><option value="v2">two</option></select
          >`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await assert.rejects(
          () =>
            fill(args).handler(
              {
                params: {
                  // Options are matched by their text, not their value.
                  uid: '1_1',
                  value: 'v2',
                },
                page: context.getSelectedMcpPage(),
              },
              response,
              context,
            ),
          error => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /Failed to interact with the element/);
            assert.ok(error.cause instanceof Error);
            assert.match(error.cause.message, /Could not find option/);
            return true;
          },
        );
      });
    });

    it('fills out a select option with an empty value by text', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<select
            ><option value="">none</option
            ><option
              value="v2"
              selected
              >two</option
            ></select
          >`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await fill(args).handler(
          {
            params: {
              uid: '1_1',
              value: 'none',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Successfully filled out the element',
        );
        const selectedValue = await page.evaluate(
          () => document.querySelector('select')?.value,
        );
        assert.strictEqual(selectedValue, '');
      });
    });

    it('fills out a textarea marked as combobox', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(html`<textarea role="combobox"></textarea>`);
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await fill(args).handler(
          {
            params: {
              uid: '1_1',
              value: '1',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Successfully filled out the element',
        );
        assert.ok(response.includeSnapshot);
        assert.ok(
          await page.evaluate(() => {
            return document.body.querySelector('textarea')?.value === '1';
          }),
        );
      });
    });

    it('fills out a textarea with long text', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(html`<textarea></textarea>`);
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        page.setDefaultTimeout(1000);
        await fill(args).handler(
          {
            params: {
              uid: '1_1',
              value: '1'.repeat(3000),
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Successfully filled out the element',
        );
        assert.ok(response.includeSnapshot);
        assert.ok(
          await page.evaluate(() => {
            return (
              document.body.querySelector('textarea')?.value.length === 3_000
            );
          }),
        );
      });
    });

    it('types text', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(html`<textarea></textarea>`);
        await page.click('textarea');
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await typeText(args).handler(
          {
            params: {
              text: 'test',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(response.responseLines[0], 'Typed text "test"');
        assert.strictEqual(
          await page.evaluate(() => {
            return document.body.querySelector('textarea')?.value;
          }),
          'test',
        );
      });
    });

    it('types text with submit key', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(html`<textarea></textarea>`);
        await page.click('textarea');
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await typeText(args).handler(
          {
            params: {
              text: 'test',
              submitKey: 'Tab',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          'Typed text "test + Tab"',
        );
        assert.strictEqual(
          await page.evaluate(() => {
            return document.body.querySelector('textarea')?.value;
          }),
          'test',
        );
        assert.ok(
          await page.evaluate(() => {
            return (
              document.body.querySelector('textarea') !== document.activeElement
            );
          }),
        );
      });
    });

    it('returns when typing opens a dialog', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          html`<input
            onkeydown="if (event.key === 'Enter') alert('submitted')"
          />`,
        );
        await page.pptrPage.focus('input');

        await typeText(args).handler(
          {params: {text: 'test', submitKey: 'Enter'}, page},
          response,
          context,
        );

        assert.deepStrictEqual(response.responseLines, [
          'Typing text "test + Enter" opened a dialog.',
        ]);
        assert.strictEqual(page.getDialog()?.message(), 'submitted');
        await page.getDialog()?.dismiss();
      });
    });

    it('reproduction: fill isolation', async () => {
      await withMcpContext(async (_response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<form>
            <input
              id="email"
              value="user@test.com"
            />
            <input
              id="password"
              type="password"
            />
          </form>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );

        // Fill email
        const response1 = new McpResponse(createMockServerConfig(args));
        await fill(args).handler(
          {
            params: {
              uid: '1_2', // email input
              value: 'new@test.com',
            },
            page: context.getSelectedMcpPage(),
          },
          response1,
          context,
        );
        assert.strictEqual(
          response1.responseLines[0],
          'Successfully filled out the element',
        );

        // Fill password
        const response2 = new McpResponse(createMockServerConfig(args));
        await fill(args).handler(
          {
            params: {
              uid: '1_3', // password input
              value: 'secret',
            },
            page: context.getSelectedMcpPage(),
          },
          response2,
          context,
        );
        assert.strictEqual(
          response2.responseLines[0],
          'Successfully filled out the element',
        );

        // Verify values
        const values = await page.evaluate(() => {
          return {
            email: (document.getElementById('email') as HTMLInputElement).value,
            password: (document.getElementById('password') as HTMLInputElement)
              .value,
          };
        });

        assert.strictEqual(
          values.email,
          'new@test.com',
          'Email should be updated correctly',
        );
        assert.strictEqual(
          values.password,
          'secret',
          'Password should be updated correctly',
        );
      });
    });

    it('toggles checkboxes', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<input
            type="checkbox"
            id="cb"
          />`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );

        // Check it
        await fill(args).handler(
          {
            params: {
              uid: '1_1',
              value: 'true',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );

        assert.strictEqual(
          response.responseLines[0],
          'Successfully filled out the element',
        );
        assert.ok(response.includeSnapshot);
        let isChecked = await page.$eval(
          '#cb',
          el => (el as HTMLInputElement).checked,
        );
        assert.strictEqual(isChecked, true);

        // Uncheck it
        await fill(args).handler(
          {
            params: {
              uid: '1_1',
              value: 'false',
            },
            page: context.getSelectedMcpPage(),
          },
          new McpResponse(createMockServerConfig(args)),
          context,
        );

        isChecked = await page.$eval(
          '#cb',
          el => (el as HTMLInputElement).checked,
        );
        assert.strictEqual(isChecked, false);
      });
    });

    it('toggles switches', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(html`
          <div
            role="switch"
            aria-checked="false"
            id="sw"
            style="width: 20px; height: 20px; background: blue;"
            onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'true' ? 'false' : 'true')"
          >
            switch
          </div>
        `);
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );

        // Turn it on
        await fill(args).handler(
          {
            params: {
              uid: '1_1',
              value: 'true',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );

        let swChecked = await page.$eval(
          '#sw',
          el => el.getAttribute('aria-checked') === 'true',
        );
        assert.strictEqual(swChecked, true);

        // Turn it off
        await fill(args).handler(
          {
            params: {
              uid: '1_1',
              value: 'false',
            },
            page: context.getSelectedMcpPage(),
          },
          new McpResponse(createMockServerConfig(args)),
          context,
        );

        swChecked = await page.$eval(
          '#sw',
          el => el.getAttribute('aria-checked') === 'true',
        );
        assert.strictEqual(swChecked, false);
      });
    });

    it('selects radio buttons', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(html`
          <input
            type="radio"
            name="group1"
            id="r1"
            checked
          />
          <input
            type="radio"
            name="group1"
            id="r2"
          />
        `);
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );

        // Initial state
        let r1Checked = await page.$eval(
          '#r1',
          el => (el as HTMLInputElement).checked,
        );
        let r2Checked = await page.$eval(
          '#r2',
          el => (el as HTMLInputElement).checked,
        );
        assert.strictEqual(r1Checked, true);
        assert.strictEqual(r2Checked, false);

        // Fill second radio with true
        await fill(args).handler(
          {
            params: {
              uid: '1_2',
              value: 'true',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );

        r1Checked = await page.$eval(
          '#r1',
          el => (el as HTMLInputElement).checked,
        );
        r2Checked = await page.$eval(
          '#r2',
          el => (el as HTMLInputElement).checked,
        );
        assert.strictEqual(r1Checked, false);
        assert.strictEqual(r2Checked, true);
      });
    });

    it('preserves a fill timeout without asserting noninteractivity or replaying input', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle, locator} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      page.pptrPage.getDefaultTimeout.returns(5000);
      const timeout = new TimeoutError('Timed out');
      locator.fill.rejects(timeout);

      await assert.rejects(
        fill(args).handler(
          {
            params: {uid: '1_1', value: 'changed', includeSnapshot: true},
            page,
          },
          response,
          context,
        ),
        error => {
          assert.ok(error instanceof Error);
          assert.equal(error.cause, timeout);
          assert.doesNotMatch(error.message, /did not become interactive/);
          return true;
        },
      );

      sinon.assert.calledOnceWithExactly(
        response.setErrorCode,
        'INTERACTION_TIMEOUT',
      );
      sinon.assert.calledOnceWithExactly(locator.setTimeout, 5070);
      sinon.assert.calledOnceWithMatch(
        locator.fill,
        'changed',
        sinon.match({signal: sinon.match.instanceOf(AbortSignal)}),
      );
      sinon.assert.notCalled(response.appendResponseLine);
      sinon.assert.notCalled(response.attachWaitForResult);
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('does not fail when filling opens a dialog', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle, locator} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      page.pptrPage.getDefaultTimeout.returns(5000);
      locator.fill.rejects(new Error('Timed out'));
      page.getDialog.returns(createMockDialog({message: 'Invalid input'}));

      await fill(args).handler(
        {
          params: {
            uid: '1_1',
            value: 'test',
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'The element was filled out and it opened a dialog.',
      );
      sinon.assert.notCalled(response.includeSnapshot);
    });
  });

  describe('drags', () => {
    it('drags one element onto another', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<div
              role="button"
              id="drag"
              draggable="true"
              >drag me</div
            >
            <div
              id="drop"
              aria-label="drop"
              style="width: 100px; height: 100px; border: 1px solid black;"
              ondrop="this.innerText = 'dropped';"
            >
            </div>
            <script>
              drag.addEventListener('dragstart', event => {
                event.dataTransfer.setData('text/plain', event.target.id);
              });
              drop.addEventListener('dragover', event => {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
              });
              drop.addEventListener('drop', event => {
                event.preventDefault();
                const data = event.dataTransfer.getData('text/plain');
                event.target.appendChild(document.getElementById(data));
              });
            </script>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await drag(args).handler(
          {
            params: {
              from_uid: '1_1',
              to_uid: '1_2',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.ok(response.includeSnapshot);
        assert.strictEqual(
          response.responseLines[0],
          'Successfully dragged an element',
        );
        assert.ok(await page.$('text/dropped'));
      });
    });

    it('returns when the drop opens a dialog', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          html`<div
              role="button"
              draggable="true"
              >drag me</div
            >
            <div
              aria-label="drop"
              style="width: 100px; height: 100px; border: 1px solid black;"
              ondragover="event.preventDefault();"
              ondrop="event.preventDefault(); alert('dropped');"
            ></div>`,
        );
        page.textSnapshot = await TextSnapshot.create(page);

        await drag(args).handler(
          {params: {from_uid: '1_1', to_uid: '1_2'}, page},
          response,
          context,
        );

        assert.deepStrictEqual(response.responseLines, [
          'The element was dragged and it opened a dialog.',
        ]);
        assert.strictEqual(page.getDialog()?.message(), 'dropped');
        await page.getDialog()?.dismiss();
      });
    });

    it('calls drag and drop on the element handles and includes snapshot', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const fromHandle = createMockElementHandle().handle;
      const toHandle = createMockElementHandle().handle;
      page.getElementByUid.withArgs('1_1').resolves(fromHandle);
      page.getElementByUid.withArgs('1_2').resolves(toHandle);

      await drag(args).handler(
        {
          params: {
            from_uid: '1_1',
            to_uid: '1_2',
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledTwice(page.getElementByUid);
      sinon.assert.calledWithExactly(page.getElementByUid.firstCall, '1_1');
      sinon.assert.calledWithExactly(page.getElementByUid.secondCall, '1_2');
      sinon.assert.calledOnceWithExactly(fromHandle.drag, toHandle);
      sinon.assert.calledOnceWithMatch(
        toHandle.drop,
        sinon.match.same(fromHandle),
      );
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Successfully dragged an element',
      );
      sinon.assert.calledOnce(response.includeSnapshot);
    });
  });

  describe('fill form', () => {
    it('stops when the locator rejects a form value', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle, locator} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      page.pptrPage.getDefaultTimeout.returns(5000);
      const timeout = new TimeoutError('Timed out');
      locator.fill.rejects(timeout);

      await assert.rejects(
        fillForm(args).handler(
          {
            params: {
              elements: [
                {uid: '1_1', value: 'abc'},
                {uid: '1_2', value: 'next'},
              ],
              includeSnapshot: true,
            },
            page,
          },
          response,
          context,
        ),
        error => {
          assert.ok(error instanceof Error);
          assert.equal(error.cause, timeout);
          assert.doesNotMatch(error.message, /did not become interactive/);
          return true;
        },
      );

      sinon.assert.calledOnceWithExactly(page.getElementByUid, '1_1');
      sinon.assert.calledOnceWithExactly(locator.setTimeout, 5030);
      sinon.assert.calledOnceWithMatch(
        locator.fill,
        'abc',
        sinon.match({signal: sinon.match.instanceOf(AbortSignal)}),
      );
      sinon.assert.notCalled(response.appendResponseLine);
      sinon.assert.notCalled(response.attachWaitForResult);
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('successfully fills out the form', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<form>
            <label
              >username<input
                name="username"
                type="text"
            /></label>
            <label
              >email<input
                name="email"
                type="text"
            /></label>
            <input
              type="submit"
              value="Submit"
            />
          </form>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await fillForm(args).handler(
          {
            params: {
              elements: [
                {
                  uid: '1_3',
                  value: 'test',
                },
                {
                  uid: '1_5',
                  value: 'test2',
                },
              ],
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.ok(response.includeSnapshot);
        assert.strictEqual(
          response.responseLines[0],
          'Successfully filled out the form',
        );
        assert.deepStrictEqual(
          await page.evaluate(() => {
            return [
              // @ts-expect-error missing types
              document.querySelector('input[name=username]').value,
              // @ts-expect-error missing types
              document.querySelector('input[name=email]').value,
            ];
          }),
          ['test', 'test2'],
        );
      });
    });

    it('fill_form handles checkboxes', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<input
              name="username"
              type="text"
            /><input
              name="cb"
              type="checkbox"
            />`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await fillForm(args).handler(
          {
            params: {
              elements: [
                {
                  uid: '1_1',
                  value: 'test',
                },
                {
                  uid: '1_2',
                  value: 'true',
                },
              ],
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          await page.evaluate(() => {
            // @ts-expect-error missing types
            return document.querySelector('input[name=username]').value;
          }),
          'test',
        );
        assert.strictEqual(
          await page.evaluate(() => {
            // @ts-expect-error missing types
            return document.querySelector('input[name=cb]').checked;
          }),
          true,
        );
      });
    });

    it('stops filling remaining elements when an element opens a dialog', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle, locator} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      page.pptrPage.getDefaultTimeout.returns(5000);
      locator.fill.rejects(new Error('Timed out'));
      page.getDialog.returns(createMockDialog({message: 'Confirm input'}));

      await fillForm(args).handler(
        {
          params: {
            elements: [
              {
                uid: '1_1',
                value: 'first',
              },
              {
                uid: '1_2',
                value: 'second',
              },
            ],
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnce(page.waitForEventsAfterAction);
      sinon.assert.calledOnceWithExactly(page.getElementByUid, '1_1');
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Filling out the element with uid 1_1 opened a dialog. The remaining elements were not filled out.',
      );
      sinon.assert.notCalled(response.attachWaitForResult);
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('does not mention remaining elements when the last element opens a dialog', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle, locator} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      page.pptrPage.getDefaultTimeout.returns(5000);
      locator.fill.onFirstCall().resolves();
      locator.fill.onSecondCall().rejects(new Error('Timed out'));
      page.getDialog.returns(createMockDialog({message: 'Confirm input'}));

      await fillForm(args).handler(
        {
          params: {
            elements: [
              {
                uid: '1_1',
                value: 'first',
              },
              {
                uid: '1_2',
                value: 'second',
              },
            ],
            includeSnapshot: true,
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnce(page.waitForEventsAfterAction);
      sinon.assert.calledTwice(page.getElementByUid);
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Filling out the element with uid 1_2 opened a dialog.',
      );
      sinon.assert.notCalled(response.attachWaitForResult);
      sinon.assert.notCalled(response.includeSnapshot);
    });

    it('stops before advancing to the next element when signal aborts as locator.fill resolves', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const {handle, locator} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      page.pptrPage.getDefaultTimeout.returns(5000);
      page.getDialog.returns(createMockDialog({message: 'Confirm input'}));
      page.waitForEventsAfterAction.callsFake(async action => {
        const abortController = new AbortController();
        locator.fill.callsFake(async () => {
          abortController.abort(new Error('Action interrupted by a dialog'));
        });
        await action(abortController.signal);
        return {};
      });

      await fillForm(args).handler(
        {
          params: {
            elements: [
              {
                uid: '1_1',
                value: 'first',
              },
              {
                uid: '1_2',
                value: 'second',
              },
            ],
          },
          page,
        },
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(page.getElementByUid, '1_1');
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        'Filling out the element with uid 1_1 opened a dialog. The remaining elements were not filled out.',
      );
    });
  });

  describe('uploadFile', () => {
    it('uploads a file to a file input', async () => {
      using testFile = createTempFile('test file content', 'test.txt');

      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<form>
            <input
              type="file"
              id="file-input"
            />
          </form>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await uploadFile(args).handler(
          {
            params: {
              uid: '1_2',
              filePaths: [testFile.path],
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.ok(response.includeSnapshot);
        assert.strictEqual(
          response.responseLines[0],
          `File uploaded from ${testFile.path}.`,
        );
      });
    });

    it('uploads multiple files to a file input', async () => {
      using firstFile = createTempFile('first file content', 'first.txt');
      using secondFile = createTempFile('second file content', 'second.txt');

      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<form>
            <input
              type="file"
              id="file-input"
              multiple
            />
          </form>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await uploadFile(args).handler(
          {
            params: {
              uid: '1_2',
              filePaths: [firstFile.path, secondFile.path],
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          `File uploaded from ${firstFile.path}, ${secondFile.path}.`,
        );
        const uploadedFileNames = await page.$eval('#file-input', el => {
          const input = el as HTMLInputElement;
          return Array.from(input.files ?? []).map(file => file.name);
        });
        assert.deepStrictEqual(uploadedFileNames, ['first.txt', 'second.txt']);
      });
    });

    it('uploads a file when clicking an element opens a file uploader', async () => {
      using testFile = createTempFile('test file content', 'test.txt');

      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<button id="file-chooser-button">Upload file</button>
            <input
              type="file"
              id="file-input"
              style="display: none;"
            />
            <script>
              document
                .getElementById('file-chooser-button')
                .addEventListener('click', () => {
                  document.getElementById('file-input').click();
                });
            </script>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await uploadFile(args).handler(
          {
            params: {
              uid: '1_1',
              filePaths: [testFile.path],
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.ok(response.includeSnapshot);
        assert.strictEqual(
          response.responseLines[0],
          `File uploaded from ${testFile.path}.`,
        );
        const uploadedFileName = await page.$eval('#file-input', el => {
          const input = el as HTMLInputElement;
          return input.files?.[0]?.name;
        });
        assert.strictEqual(uploadedFileName, 'test.txt');
      });
    });

    it('uploads multiple files when clicking an element opens a multi-file uploader', async () => {
      using firstFile = createTempFile('first file content', 'first.txt');
      using secondFile = createTempFile('second file content', 'second.txt');

      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<button id="file-chooser-button">Upload files</button>
            <input
              type="file"
              id="file-input"
              multiple
              style="display: none;"
            />
            <script>
              document
                .getElementById('file-chooser-button')
                .addEventListener('click', () => {
                  document.getElementById('file-input').click();
                });
            </script>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );
        await uploadFile(args).handler(
          {
            params: {
              uid: '1_1',
              filePaths: [firstFile.path, secondFile.path],
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(
          response.responseLines[0],
          `File uploaded from ${firstFile.path}, ${secondFile.path}.`,
        );
        const uploadedFileNames = await page.$eval('#file-input', el => {
          const input = el as HTMLInputElement;
          return Array.from(input.files ?? []).map(file => file.name);
        });
        assert.deepStrictEqual(uploadedFileNames, ['first.txt', 'second.txt']);
      });
    });

    it('throws an error if multiple files are uploaded through an element that opens a single-file uploader', async () => {
      using firstFile = createTempFile('first file content', 'first.txt');
      using secondFile = createTempFile('second file content', 'second.txt');

      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<button id="file-chooser-button">Upload file</button>
            <input
              type="file"
              id="file-input"
              style="display: none;"
            />
            <script>
              document
                .getElementById('file-chooser-button')
                .addEventListener('click', () => {
                  document.getElementById('file-input').click();
                });
            </script>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );

        await assert.rejects(
          uploadFile(args).handler(
            {
              params: {
                uid: '1_1',
                filePaths: [firstFile.path, secondFile.path],
              },
              page: context.getSelectedMcpPage(),
            },
            response,
            context,
          ),
          {
            message:
              'Multiple file uploads only work with <input type=file multiple>',
          },
        );
        const uploadedFileCount = await page.$eval('#file-input', el => {
          const input = el as HTMLInputElement;
          return input.files?.length ?? 0;
        });
        assert.strictEqual(uploadedFileCount, 0);
      });
    });

    it('throws an error if the element is not a file input and does not open a file chooser', async () => {
      using testFile = createTempFile('test file content', 'test.txt');

      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(html`<div>Not a file input</div>`);
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );

        await assert.rejects(
          uploadFile(args).handler(
            {
              params: {
                uid: '1_1',
                filePaths: [testFile.path],
              },
              page: context.getSelectedMcpPage(),
            },
            response,
            context,
          ),
          {
            message:
              'Failed to upload file. The element could not accept the file directly, and clicking it did not trigger a file chooser.',
          },
        );

        assert.strictEqual(response.responseLines.length, 0);
        assert.strictEqual(response.snapshotParams, undefined);
      });
    });

    it('throws an error without opening a file chooser if multiple files are uploaded to an input without multiple attribute', async () => {
      using firstFile = createTempFile('first file content', 'first.txt');
      using secondFile = createTempFile('second file content', 'second.txt');

      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<form>
            <input
              type="file"
              id="file-input"
            />
          </form>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );

        const waitForFileChooser = sinon.spy(page, 'waitForFileChooser');
        await assert.rejects(
          uploadFile(args).handler(
            {
              params: {
                uid: '1_2',
                filePaths: [firstFile.path, secondFile.path],
              },
              page: context.getSelectedMcpPage(),
            },
            response,
            context,
          ),
          {
            message:
              'Multiple file uploads only work with <input type=file multiple>',
          },
        );
        sinon.assert.notCalled(waitForFileChooser);
      });
    });
  });

  describe('press_key', () => {
    it('processes press_key', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<script>
            logs = [];
            document.addEventListener('keydown', e => logs.push('d' + e.key));
            document.addEventListener('keyup', e => logs.push('u' + e.key));
          </script>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );

        await pressKey(args).handler(
          {
            params: {
              key: ['C', 'Control', 'Shift'],
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );

        assert.strictEqual(
          response.responseLines[0],
          'Successfully pressed key: Control+Shift+C',
        );
        assert.deepStrictEqual(await page.evaluate('logs'), [
          'dControl',
          'dShift',
          'dC',
          'uC',
          'uShift',
          'uControl',
        ]);
      });
    });

    it('returns when the key press opens a dialog', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          html`<input
            onkeydown="if (event.key === 'Enter') alert('pressed')"
            onkeyup="if (event.key === 'Shift') this.dataset.released = 'true'"
          />`,
        );
        await page.pptrPage.focus('input');

        await pressKey(args).handler(
          {params: {key: ['Enter', 'Shift']}, page},
          response,
          context,
        );

        assert.deepStrictEqual(response.responseLines, [
          'Pressing the key Shift+Enter opened a dialog.',
        ]);
        assert.strictEqual(page.getDialog()?.message(), 'pressed');
        await page.getDialog()?.dismiss();
        // The held modifier is still released once the dialog is closed.
        await page.pptrPage.waitForSelector('input[data-released="true"]');
      });
    });

    it('parses valid keys and rejects invalid keys in press_key and type_text schemas', () => {
      const {args} = createHandlerMocks();
      const pressKeySchema = zod.object(pressKey(args).schema);
      assert.deepStrictEqual(
        pressKeySchema.safeParse({pageId: 1, key: 'Control+Shift+C'}),
        {
          success: true,
          data: {
            pageId: 1,
            key: ['C', 'Control', 'Shift'],
          },
        },
      );
      const invalidPressKey = pressKeySchema.safeParse({
        pageId: 1,
        key: 'NotAKey',
      });
      assert.strictEqual(invalidPressKey.success, false);
      assert.match(
        invalidPressKey.error.issues[0].message,
        /^Error: NotAKey is invalid\. Valid keys are: /,
      );

      const typeTextSchema = zod.object(typeText(args).schema);
      assert.deepStrictEqual(
        typeTextSchema.safeParse({
          pageId: 1,
          text: 'hello',
          submitKey: 'Enter',
        }),
        {
          success: true,
          data: {
            pageId: 1,
            text: 'hello',
            submitKey: 'Enter',
          },
        },
      );
      assert.deepStrictEqual(
        typeTextSchema.safeParse({pageId: 1, text: 'hello', submitKey: ''}),
        {
          success: true,
          data: {
            pageId: 1,
            text: 'hello',
            submitKey: undefined,
          },
        },
      );
      const invalidSubmitKey = typeTextSchema.safeParse({
        pageId: 1,
        text: 'hello',
        submitKey: 'NotAKey',
      });
      assert.strictEqual(invalidSubmitKey.success, false);
      assert.match(
        invalidSubmitKey.error.issues[0].message,
        /^Error: NotAKey is invalid\. Valid keys are: /,
      );
    });

    it('releases held modifiers when the main key press fails', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html`<script>
            logs = [];
            document.addEventListener('keydown', e => logs.push('d' + e.key));
            document.addEventListener('keyup', e => logs.push('u' + e.key));
          </script>`,
        );
        context.getSelectedMcpPage().textSnapshot = await TextSnapshot.create(
          context.getSelectedMcpPage(),
        );

        // Simulate the main key press failing mid-sequence (e.g. a CDP
        // hiccup) after the modifiers have already been pressed down.
        const pressStub = sinon
          .stub(page.keyboard, 'press')
          .throws(new Error('injected press failure'));

        try {
          await assert.rejects(
            pressKey(args).handler(
              {
                params: {
                  key: ['C', 'Control', 'Shift'],
                },
                page: context.getSelectedMcpPage(),
              },
              response,
              context,
            ),
          );
        } finally {
          pressStub.restore();
        }

        // The modifiers were pressed down; both must be released even though
        // the main key press threw, otherwise the browser is left with the
        // modifiers logically stuck down.
        assert.deepStrictEqual(await page.evaluate('logs'), [
          'dControl',
          'dShift',
          'uShift',
          'uControl',
        ]);
      });
    });
  });
});
