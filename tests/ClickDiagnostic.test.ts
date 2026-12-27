// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {ClickObservation} from '../src/ClickDiagnostic.js';
import {TextSnapshot} from '../src/TextSnapshot.js';
import {CdpFrame} from '../src/third_party/browser.js';
import {click} from '../src/tools/input.js';
import {readClickObservationMessage} from '../src/utils/clickObservation.js';

import {createHandlerMocks, createMockElementHandle} from './mocks.js';
import {serverHooks} from './server.js';
import {html, withMcpContext} from './utils.js';

describe('ClickDiagnostic', () => {
  const server = serverHooks();

  it('distinguishes pointer delivery from focus and form submission', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(html`
        <form>
          <button><span style="display:block;padding:20px">Send</span></button>
        </form>
        <script>
          document.querySelector('form').addEventListener('submit', () => {
            window.addEventListener('submit', event => event.preventDefault(), {
              once: true,
            });
          });
        </script>
      `);
      page.textSnapshot = await TextSnapshot.create(page);
      const target = [...page.textSnapshot.idToNode.values()].find(
        node => node.role === 'button',
      );
      assert.ok(target);
      await click(args).handler(
        {params: {uid: target.id}, page},
        response,
        context,
      );
      const report = response.clickDiagnostic;
      assert.ok(report);
      assert.equal(report.dispatch, 'returned');
      assert.equal(report.delivery, 'observed');
      assert.equal(report.form?.submitter, 'target');
      assert.equal(report.form?.defaultPrevented, true);
      assert.equal(
        report.events?.filter(event => event.type === 'click' && event.trusted)
          .length,
        1,
      );
      assert.ok(
        report.events?.some(
          event => event.type === 'click' && event.target === 'descendant',
        ),
      );
      assert.equal(report.target?.stable, true);
      assert.equal(report.target?.after?.connected, true);
      assert.doesNotMatch(JSON.stringify(report), /Send|<form|localhost/);
    });
  });

  it('records a cancelled submit when the form itself is the UID target', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(html`
        <form
          aria-label="Target form"
          style="width:320px;height:180px"
          onclick="if (event.target === this) this.requestSubmit(this.querySelector('button'))"
          onsubmit="event.preventDefault()"
        >
          <button>Submit</button>
        </form>
      `);
      page.textSnapshot = await TextSnapshot.create(page);
      const target = [...page.textSnapshot.idToNode.values()].find(
        node => node.role === 'form' && node.name === 'Target form',
      );
      assert.ok(target);
      await click(args).handler(
        {params: {uid: target.id}, page},
        response,
        context,
      );
      const report = response.clickDiagnostic;
      assert.ok(report);
      assert.equal(report.dispatch, 'returned');
      assert.equal(report.delivery, 'observed');
      assert.equal(report.form?.associated, true);
      assert.equal(report.form?.submitObserved, true);
      assert.equal(report.form?.submitter, 'other');
      assert.equal(report.form?.defaultPrevented, true);
      assert.equal(
        report.events?.find(event => event.type === 'submit')?.target,
        'form',
      );
      assert.equal(
        report.events?.find(event => event.type === 'click')?.target,
        'target',
      );
    });
  });

  it('records cancellation after bubbling', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(html`
        <form><button>Send</button></form>
        <script>
          document.querySelector('button').addEventListener('click', () => {
            window.addEventListener('click', event => event.preventDefault(), {
              once: true,
            });
          });
        </script>
      `);
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      const report = response.clickDiagnostic;
      assert.equal(report?.delivery, 'observed');
      const event = report?.events?.find(event => event.type === 'click');
      assert.equal(event?.phase, 'complete');
      assert.equal(event?.bubbleObserved, true);
      assert.equal(event?.defaultPrevented, true);
      assert.equal(report?.form?.submitObserved, undefined);
    });
  });

  it('does not promote a synthetic or unrelated click', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<button id="target">Target</button><button id="other">Other</button>',
      );
      using target = await page.pptrPage.$('#target');
      using other = await page.pptrPage.$('#other');
      assert.ok(target);
      assert.ok(other);
      const observation = page.beginClick({count: 1});
      try {
        await observation.prepare(target, new AbortController().signal);
        await observation.arm(new AbortController().signal);
        observation.dispatch();
        await target.evaluate(node => {
          if (node instanceof HTMLElement) {
            node.click();
          }
        });
        await other.click();
        observation.returned();
        await observation.stop();
        const report = observation.finish();
        assert.equal(report.delivery, 'other-target');
        assert.ok(
          report.events?.some(
            event => event.type === 'click' && !event.trusted,
          ),
        );
        assert.ok(
          report.events?.some(
            event =>
              event.type === 'click' &&
              event.trusted &&
              event.target === 'other',
          ),
        );
      } finally {
        observation.dispose();
      }
    });
  });

  it('does not promote a trusted event for another button', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<button oncontextmenu="event.preventDefault()">Target</button>',
      );
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const observation = page.beginClick({count: 1, button: 'left'});
      try {
        await observation.prepare(target, new AbortController().signal);
        await observation.arm(new AbortController().signal);
        observation.dispatch();
        await target.click({button: 'right'});
        observation.returned();
        await observation.stop();
        const report = observation.finish();
        assert.notEqual(report.delivery, 'observed');
        assert.ok(
          report.events?.some(event => event.trusted && event.button === 2),
        );
      } finally {
        observation.dispose();
      }
    });
  });

  it('identifies a trusted click on the associated form as another recipient', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<form style="position:fixed;inset:0"><button>Target</button></form>',
      );
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const observation = page.beginClick({count: 1});
      try {
        await observation.prepare(target, new AbortController().signal);
        await observation.arm(new AbortController().signal);
        observation.dispatch();
        await page.pptrPage.mouse.click(500, 500);
        observation.returned();
        await observation.stop();
        const report = observation.finish();
        assert.equal(report.delivery, 'other-target');
        assert.equal(report.form?.submitObserved, undefined);
      } finally {
        observation.dispose();
      }
    });
  });

  it('links a child UID to its native submit control without reading form values', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<form onsubmit="event.preventDefault()"><button><span>Target</span></button></form>',
      );
      using target = await page.pptrPage.$('span');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      assert.equal(response.clickDiagnostic?.delivery, 'observed');
      assert.equal(response.clickDiagnostic?.form?.associated, true);
      assert.equal(response.clickDiagnostic?.form?.submitter, 'control');
      assert.equal(response.clickDiagnostic?.form?.defaultPrevented, true);
    });
  });

  it('does not report an unknown custom form link as absent', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<form><custom-control style="display:block;width:100px;height:40px">Target</custom-control></form>',
      );
      using target = await page.pptrPage.$('custom-control');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      assert.equal(response.clickDiagnostic?.delivery, 'observed');
      assert.equal(response.clickDiagnostic?.form, undefined);
    });
  });

  for (const mode of ['dialog', 'navigation', 'cancellation']) {
    it(`keeps a single input across dialog, navigation and cancellation (${mode})`, async () => {
      if (mode === 'cancellation') {
        const {args, page, context, response} = createHandlerMocks();
        const {handle} = createMockElementHandle();
        const controller = new AbortController();
        page.getElementByUid.resolves(handle);
        handle.click.callsFake(async () => controller.abort());
        await click(args).handler(
          {params: {uid: 'fixture'}, page, signal: controller.signal},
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
        return;
      }
      server.addHtmlRoute('/click-finish', '<p>Arrived</p>');
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          mode === 'dialog'
            ? '<button onclick="alert(\'fixture\')">Open</button>'
            : `<a href="${server.getRoute('/click-finish')}">Open</a>`,
        );
        using target = await page.pptrPage.$('button, a');
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        const send = sinon.spy(target, 'click');
        const frame = target.frame;
        assert.ok(frame instanceof CdpFrame);
        const session = frame._client();
        const baseline = session.listenerCount('Runtime.bindingCalled');
        try {
          await click(args).handler(
            {params: {uid: 'fixture'}, page},
            response,
            context,
          );
          sinon.assert.calledOnce(send);
          const report = response.clickDiagnostic;
          assert.ok(report);
          assert.notEqual(report.dispatch, 'not-sent');
          assert.equal(report.delivery, 'observed');
          assert.equal(report.incomplete, true);
          assert.equal(
            session.listenerCount('Runtime.bindingCalled'),
            baseline,
          );
        } finally {
          await page.getDialog()?.dismiss();
          page.clearDialog();
        }
      });
    });
  }

  it('keeps the observed recipient when the center hit changes before input', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent('<button>Target</button>');
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      const nativeClick = target.click.bind(target);
      const send = sinon.stub(target, 'click').callsFake(async options => {
        await page.pptrPage.evaluate(() => {
          const cover = document.createElement('aside');
          cover.style.cssText = 'position:fixed;inset:0;z-index:10';
          document.body.append(cover);
        });
        await nativeClick(options);
      });
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      assert.equal(response.clickDiagnostic?.target?.hit, 'target');
      assert.equal(response.clickDiagnostic?.delivery, 'other-target');
      sinon.assert.calledOnce(send);
    });
  });

  for (const targetKind of ['label', 'control']) {
    it(`recognizes the associated ${targetKind} without claiming a form submit`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          '<input id="check" type="checkbox"><label for="check">Check</label>',
        );
        using target = await page.pptrPage.$(
          targetKind === 'label' ? 'label' : 'input',
        );
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        await click(args).handler(
          {params: {uid: 'fixture'}, page},
          response,
          context,
        );
        assert.equal(response.clickDiagnostic?.delivery, 'observed');
        assert.equal(response.clickDiagnostic?.form?.associated, false);
        assert.equal(response.clickDiagnostic?.form?.submitObserved, undefined);
      });
    });
  }

  for (const mode of ['invalid', 'foreign-submit', 'focus-down-up']) {
    it(`does not invent click delivery or submission from ${mode}`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(html`
          <form id="own"><input required /><button>Target</button></form>
          <form id="foreign"><button>Foreign</button></form>
          <script>
            window.addEventListener('submit', event => event.preventDefault());
          </script>
        `);
        using target = await page.pptrPage.$('#own button');
        assert.ok(target);
        if (mode === 'invalid') {
          sinon.stub(page, 'getElementByUid').resolves(target);
          await click(args).handler(
            {params: {uid: 'fixture'}, page},
            response,
            context,
          );
          assert.equal(response.clickDiagnostic?.form?.invalid, true);
          assert.equal(
            response.clickDiagnostic?.form?.submitObserved,
            undefined,
          );
          return;
        }
        const observation = page.beginClick({count: 1});
        try {
          await observation.prepare(target, new AbortController().signal);
          await observation.arm(new AbortController().signal);
          observation.dispatch();
          if (mode === 'foreign-submit') {
            await page.pptrPage.$eval('#foreign', node => {
              if (node instanceof HTMLFormElement) {
                node.requestSubmit();
              }
            });
          } else {
            await target.focus();
            await target.hover();
            await page.pptrPage.mouse.down();
            await page.pptrPage.mouse.move(500, 500);
            await page.pptrPage.mouse.up();
          }
          observation.returned();
          await observation.stop();
          const report = observation.finish();
          assert.notEqual(report.delivery, 'observed');
          assert.equal(report.form?.submitObserved, undefined);
        } finally {
          observation.dispose();
        }
      });
    });
  }

  for (const button of ['left', 'right'] satisfies Array<'left' | 'right'>) {
    it(`observes a native double ${button} sequence without a second input`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          '<button oncontextmenu="event.preventDefault()">Target</button>',
        );
        using target = await page.pptrPage.$('button');
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        const send = sinon.spy(target, 'click');
        await click(args).handler(
          {params: {uid: 'fixture', dblClick: true, button}, page},
          response,
          context,
        );
        const report = response.clickDiagnostic;
        assert.equal(report?.count, 2);
        assert.equal(report?.button, button);
        assert.equal(report?.delivery, 'observed');
        assert.ok(
          report?.events?.some(
            event =>
              event.type === (button === 'left' ? 'dblclick' : 'contextmenu') &&
              event.trusted,
          ),
        );
        sinon.assert.calledOnceWithExactly(send, {count: 2, button});
      });
    });
  }

  it('does not count a forwarded label click as a complete double sequence', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(html`
        <input
          id="check"
          type="checkbox"
        />
        <label for="check">Target</label>
        <script>
          document.querySelector('label').addEventListener(
            'click',
            () => {
              const cover = document.createElement('aside');
              cover.style.cssText = 'position:fixed;inset:0;z-index:10';
              document.body.append(cover);
            },
            {once: true},
          );
        </script>
      `);
      using target = await page.pptrPage.$('label');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      await click(args).handler(
        {params: {uid: 'fixture', dblClick: true}, page},
        response,
        context,
      );
      assert.equal(response.clickDiagnostic?.delivery, 'partial');
      assert.ok(
        response.clickDiagnostic?.events?.some(
          event => event.type === 'click' && event.target === 'control',
        ),
      );
    });
  });

  for (const mode of ['frame', 'shadow']) {
    it(`marks partial ${mode} coverage without substituting a retargeted recipient`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        using target = await (async () => {
          if (mode === 'shadow') {
            return await page.pptrPage.evaluateHandle(() => {
              const host = document.createElement('div');
              const button = document.createElement('button');
              button.textContent = 'Target';
              document.body.append(host);
              host.attachShadow({mode: 'open'}).append(button);
              return button;
            });
          }
          await page.pptrPage.setContent(
            '<iframe srcdoc="<button>Target</button>"></iframe>',
          );
          const frame = page.pptrPage
            .frames()
            .find(frame => frame !== page.pptrPage.mainFrame());
          assert.ok(frame);
          return await frame.$('button');
        })();
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        await click(args).handler(
          {params: {uid: 'fixture'}, page},
          response,
          context,
        );
        assert.equal(response.clickDiagnostic?.incomplete, true);
        assert.equal(response.clickDiagnostic?.target?.hit, 'unknown');
        assert.equal(response.clickDiagnostic?.delivery, 'observed');
      });
    });
  }

  it('cleans an abandoned installation before a later action can add facts', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent('<button>Target</button>');
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const frame = target.frame;
      assert.ok(frame instanceof CdpFrame);
      const session = frame._client();
      const baseline = session.listenerCount('Runtime.bindingCalled');
      const observation = page.beginClick({count: 1});
      const controller = new AbortController();
      const preparing = observation.prepare(target, controller.signal);
      controller.abort();
      await preparing;
      await observation.stop(controller.signal);
      const report = observation.finish();
      assert.equal(report.dispatch, 'not-sent');
      assert.equal(report.events, undefined);
      assert.equal(session.listenerCount('Runtime.bindingCalled'), baseline);
      await target.click();
      assert.equal(report.events, undefined);
      assert.equal(
        await frame
          .isolatedRealm()
          .evaluate(
            () =>
              Object.getOwnPropertyNames(globalThis).filter(key =>
                key.startsWith('__agenticClick_'),
              ).length,
          ),
        0,
      );
    });
  });

  it('bounds DOM records, removes its binding and freezes the first result', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent('<button>Target</button>');
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const frame = target.frame;
      assert.ok(frame instanceof CdpFrame);
      const world = frame.isolatedRealm();
      const countBindings = () =>
        world.evaluate(
          () =>
            Object.getOwnPropertyNames(globalThis).filter(key =>
              key.startsWith('__agenticClick_'),
            ).length,
        );
      const baseline = await countBindings();
      const observation = page.beginClick({count: 1});
      await observation.prepare(target, new AbortController().signal);
      await observation.arm(new AbortController().signal);
      observation.dispatch();
      await target.evaluate(node => {
        for (let i = 0; i < 40; i++) {
          node.dispatchEvent(new MouseEvent('click', {bubbles: true}));
        }
      });
      observation.returned();
      await observation.stop();
      const report = observation.finish();
      observation.dispose();
      assert.equal(report.events?.length, 32);
      assert.equal(report.truncated, true);
      assert.equal(report.incomplete, true);
      assert.notEqual(report.delivery, 'observed');
      assert.equal(await countBindings(), baseline);
      const initial = JSON.stringify(report);
      await target.click();
      assert.equal(JSON.stringify(report), initial);
    });
  });

  it('respects disabled JavaScript observation without suppressing native input', async () => {
    await withMcpContext(
      async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent('<button>Target</button>');
        using target = await page.pptrPage.$('button');
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        const send = sinon.spy(target, 'click');
        await click(args).handler(
          {params: {uid: 'fixture'}, page},
          response,
          context,
        );
        assert.equal(response.clickDiagnostic?.dispatch, 'returned');
        assert.equal(response.clickDiagnostic?.delivery, 'unknown');
        assert.equal(response.clickDiagnostic?.events, undefined);
        assert.equal(response.clickDiagnostic?.incomplete, true);
        sinon.assert.calledOnce(send);
      },
      {},
      {javascriptEvaluation: false},
    );
  });

  for (const condition of ['disabled', 'stale', 'obscured']) {
    it(`reports ${condition} preparation without claiming dispatch or delivery`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent('<button>Target</button>');
        using target = await page.pptrPage.$('button');
        assert.ok(target);
        await target.evaluate((node, condition) => {
          if (condition === 'disabled') {
            node.disabled = true;
          } else if (condition === 'stale') {
            node.remove();
          } else {
            const cover = document.createElement('aside');
            cover.style.cssText = 'position:fixed;inset:0;z-index:10';
            document.body.append(cover);
          }
        }, condition);
        page.pptrPage.setDefaultTimeout(150);
        sinon.stub(page, 'getElementByUid').resolves(target);
        const send = sinon.spy(target, 'click');
        await assert.rejects(
          click(args).handler(
            {params: {uid: 'fixture'}, page},
            response,
            context,
          ),
        );
        assert.equal(response.clickDiagnostic?.dispatch, 'not-sent');
        assert.equal(response.clickDiagnostic?.delivery, 'unknown');
        assert.equal(response.clickDiagnostic?.events, undefined);
        sinon.assert.notCalled(send);
      });
    });
  }

  it('never promotes unavailable observation to a miss', () => {
    const observation = new ClickObservation({count: 1});
    observation.dispatch();
    observation.returned();
    const report = observation.finish();
    assert.equal(report.dispatch, 'returned');
    assert.equal(report.delivery, 'unknown');
    assert.equal(report.incomplete, true);
    observation.dispose();
  });

  it('releases host listeners on expiry even while input is still pending', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent('<button>Target</button>');
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const frame = target.frame;
      assert.ok(frame instanceof CdpFrame);
      const session = frame._client();
      const baseline = session.listenerCount('Runtime.bindingCalled');
      const observation = page.beginClick({count: 1});
      const timers = sinon.spy(globalThis, 'setTimeout');
      try {
        await observation.prepare(target, new AbortController().signal);
        await observation.arm(new AbortController().signal);
        observation.dispatch();
        const expiry = timers.getCalls().find(call => call.args[1] === 60000);
        assert.ok(expiry);
        expiry.args[0]();
        assert.equal(session.listenerCount('Runtime.bindingCalled'), baseline);
        const report = observation.finish();
        assert.equal(report.dispatch, 'attempted');
        assert.equal(report.incomplete, true);
      } finally {
        observation.dispose();
        timers.restore();
      }
    });
  });

  it('keeps a settled false separate from an early unknown cancellation', () => {
    assert.deepEqual(
      readClickObservationMessage(
        '{"kind":"settled","order":1,"phase":"bubble"}',
      ),
      {kind: 'settled', order: 1, phase: 'bubble'},
    );
    assert.deepEqual(
      readClickObservationMessage(
        '{"kind":"settled","order":1,"phase":"complete","defaultPrevented":false}',
      ),
      {kind: 'settled', order: 1, phase: 'complete', defaultPrevented: false},
    );
    assert.equal(
      readClickObservationMessage(
        '{"kind":"settled","order":1,"phase":"bubble","defaultPrevented":false}',
      ),
      undefined,
    );
  });

  it('rejects unbounded, contradictory and unsafe transport fields', () => {
    for (const payload of [
      '{',
      JSON.stringify({kind: 'overflow', dropped: 65536}),
      JSON.stringify({kind: 'overflow', dropped: -1}),
      JSON.stringify({kind: 'overflow', dropped: 1, url: 'SECRET'}),
      JSON.stringify({
        kind: 'event',
        event: {
          order: 1,
          type: 'click',
          target: 'target',
          trusted: true,
          cancelable: false,
          phase: 'capture',
          defaultPrevented: true,
          elapsedMs: 0,
        },
      }),
      JSON.stringify({
        kind: 'event',
        event: {
          order: 1,
          type: 'click',
          target: 'target',
          trusted: true,
          cancelable: true,
          phase: 'capture',
          elapsedMs: 86400001,
        },
      }),
      ' '.repeat(8193),
    ]) {
      assert.equal(readClickObservationMessage(payload), undefined);
    }
  });
});
