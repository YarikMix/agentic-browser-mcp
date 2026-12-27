// Copyright 2025 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import type {ClickObservation, ClickOptions} from '../ClickDiagnostic.js';
import type {ParsedArguments} from '../config/mcp-options.js';
import type {
  ElementHandle,
  JSHandle,
  KeyInput,
  MouseClickOptions,
} from '../third_party/browser.js';
import {loadBrowser, zod} from '../third_party/index.js';
import type {TextSnapshotNode} from '../types.js';
import {validateBackgroundPopupUrl} from '../utils/backgroundPopup.js';
import {observeInputTarget, waitForClickTarget} from '../utils/clickTarget.js';
import {parseKey, throwIfInvalidKey} from '../utils/keyboard.js';
import {logger} from '../utils/logger.js';
import {raceWithSignal} from '../utils/raceWithSignal.js';
import {raceWithTimeout} from '../utils/raceWithTimeout.js';
import type {WaitForEventsResult} from '../utils/WaitForHelper.js';
import {zodTransform} from '../utils/zod.js';

import {ToolCategory} from './categories.js';
import {
  definePageTool,
  ElementLookupError,
  type ContextPage,
  type PageToolFactory,
  type Response,
  type ResponseErrorCode,
} from './ToolDefinition.js';

const dblClickSchema = zod
  .boolean()
  .optional()
  .describe('Set to true for double clicks. Default is false.');

const buttonSchema = zod
  .enum(['left', 'right'])
  .optional()
  .describe(
    'Mouse button to click with. Default is "left". Use "right" to open a context menu.',
  );

const includeSnapshotSchema = zod
  .boolean()
  .optional()
  .describe('Whether to include a snapshot in the response. Default is false.');

function clickVerb(dblClick?: boolean, button?: 'left' | 'right'): string {
  const verb = button === 'right' ? 'right clicked' : 'clicked';
  return dblClick ? `double ${verb}` : verb;
}

const submitKeySchema = zod
  .string()
  // An empty string means no submit key, as before.
  .transform(
    zodTransform((key): KeyInput | undefined =>
      key === '' ? undefined : throwIfInvalidKey(key),
    ),
  )
  .optional()
  .describe(
    'Optional key to press after typing. E.g., "Enter", "Tab", "Escape"',
  );

/**
 * Locator actions abort or time out while the page is blocked by a JavaScript
 * dialog, even though the action itself was dispatched and opened that dialog.
 * The open dialog is already reported in the response, so treat this as an
 * interruption instead of a failure.
 */
function handleActionError(
  error: unknown,
  uid: string,
  page: ContextPage,
): void {
  if (page.getDialog()) {
    logger?.('action interrupted by a dialog');
    return;
  }

  logger?.('failed to act using a locator');
  throw new Error(`Failed to interact with the element with uid ${uid}.`, {
    cause: error,
  });
}

function handleInputLookupError(
  error: unknown,
  page: ContextPage,
  response: Response,
  signal?: AbortSignal,
): never {
  if (
    error instanceof ElementLookupError &&
    !page.getDialog() &&
    !signal?.aborted
  ) {
    response.setErrorCode(error.code);
  }
  throw error;
}

async function getInputHandle(
  uid: string,
  page: ContextPage,
  response: Response,
  signal?: AbortSignal,
): Promise<ElementHandle<Element>> {
  return await page
    .getElementByUid(uid)
    .catch(error => handleInputLookupError(error, page, response, signal));
}

// Состояние после отказа — наблюдение, а не доказательство его причины.
async function handleInputError(
  error: unknown,
  page: ContextPage,
  response: Response,
  options: {
    handle?: ElementHandle<Element>;
    otherHandle?: ElementHandle<Element>;
    pointer?: boolean;
    signal?: AbortSignal;
    cancelSignal?: AbortSignal;
  } = {},
): Promise<never> {
  const signal =
    options.cancelSignal && options.signal
      ? AbortSignal.any([options.cancelSignal, options.signal])
      : (options.cancelSignal ?? options.signal);
  if (
    page.getDialog() ||
    signal?.aborted ||
    (error instanceof Error &&
      ['AbortError', 'ProtocolError', 'TargetCloseError'].includes(error.name))
  ) {
    throw error;
  }
  const {TimeoutError} = await loadBrowser();
  let code: ResponseErrorCode | undefined;
  if (error instanceof TimeoutError) {
    code = 'INTERACTION_TIMEOUT';
  }
  for (const handle of [options.handle, options.otherHandle]) {
    if (!handle) {
      continue;
    }
    try {
      const observed = await raceWithTimeout(
        handle.evaluate(observeInputTarget, {
          pointer: options.pointer === true,
        }),
        {
          timeoutMs: 200,
          signal,
          createError: () => new Error('Interaction observation unavailable.'),
        },
      );
      if (observed && observed !== 'moving' && observed !== 'scroll') {
        code = observed;
        break;
      }
    } catch {
      // Недоступное наблюдение не меняет исходный отказ.
      break;
    }
  }
  if (code && !page.getDialog() && !signal?.aborted) {
    response.setErrorCode(code);
  }
  throw error;
}

/**
 * Runs raw mouse or keyboard input. Unlike locator actions, these CDP calls
 * take no AbortSignal and do not return while a JavaScript dialog is open, so
 * the action is raced against the signal that is aborted when a dialog opens.
 * Returns `undefined` if the action opened a dialog.
 */
async function waitForEventsAfterRawInput(
  page: ContextPage,
  response: Response,
  action: (signal: AbortSignal) => Promise<void>,
  options: {
    target?: () => ElementHandle<Element>;
    otherTarget?: () => ElementHandle<Element> | undefined;
    cancelSignal?: AbortSignal;
  } = {},
): Promise<WaitForEventsResult | undefined> {
  try {
    return await page.waitForEventsAfterAction(signal =>
      raceWithSignal(
        action(signal).catch(error =>
          handleInputError(error, page, response, {
            signal,
            cancelSignal: options.cancelSignal,
            handle: options.target?.(),
            otherHandle: options.otherTarget?.(),
            pointer: true,
          }),
        ),
        signal,
      ),
    );
  } catch (error) {
    if (!page.getDialog()) {
      throw error;
    }
    logger?.('action interrupted by a dialog');
    return undefined;
  }
}

function isNativeSelectHandle(
  handle: JSHandle<HTMLSelectElement | null>,
): handle is ElementHandle<HTMLSelectElement> {
  return handle.asElement() !== null;
}

async function selectNativeSelectOption(
  handle: ElementHandle<Element>,
  signal: AbortSignal,
  page: ContextPage,
  response: Response,
  cancelSignal?: AbortSignal,
): Promise<boolean> {
  using select = await handle.evaluateHandle(node => {
    if (!(node instanceof HTMLOptionElement)) {
      return null;
    }

    const select = node.closest('select');
    if (!select || select.multiple || select.disabled || node.disabled) {
      return null;
    }

    const parentElement = node.parentElement;
    if (
      parentElement instanceof HTMLOptGroupElement &&
      parentElement.disabled
    ) {
      return null;
    }

    return select;
  });

  if (!isNativeSelectHandle(select)) {
    return false;
  }

  using valueHandle = await handle.getProperty('value');

  const value = await valueHandle.jsonValue();
  if (typeof value !== 'string') {
    return false;
  }
  await select
    .asLocator()
    .fill(value, {signal})
    .catch(error =>
      handleInputError(error, page, response, {
        handle: select,
        signal,
        cancelSignal,
      }),
    );

  return true;
}

// Диагностика не продлевает срок подготовки и не отменяет единственный ввод
async function finishClickObservationPreparation(
  observation: ClickObservation,
  preparation: Promise<void>,
  signal: AbortSignal,
  deadlineMs?: number,
): Promise<void> {
  const remainingMs =
    deadlineMs === undefined
      ? undefined
      : Math.max(0, deadlineMs - performance.now());
  if (remainingMs === 0) {
    observation.disposeDom();
    return;
  }
  let skipped = false;
  const enrichment = (async () => {
    await preparation;
    if (!skipped && !signal.aborted) {
      await observation.arm(signal);
    }
  })();
  try {
    if (remainingMs === undefined) {
      await raceWithSignal(enrichment, signal);
    } else {
      await raceWithTimeout(enrichment, {
        timeoutMs: remainingMs,
        signal,
        createError: () => new Error('Click observation preparation timed out'),
      });
    }
  } catch {
    skipped = true;
    observation.disposeDom();
  }
}

const clickSchema = {
  uid: zod
    .string()
    .describe(
      'The uid of an element on the page from the page content snapshot',
    ),
  dblClick: dblClickSchema,
  button: buttonSchema,
  backgroundPopupUrl: zod
    .string()
    .transform(zodTransform(value => validateBackgroundPopupUrl(value).href))
    .optional()
    .describe(
      'Opt-in expected absolute HTTP(S) origin and pathname, without credentials, query or fragment. Only a single left activation of an enabled visible top-document HTML preview button is supported. Requires JavaScript evaluation; the page supplies the query. Constrains the initial GET, not redirects.',
    ),
  includeSnapshot: includeSnapshotSchema,
};

export const click: PageToolFactory = definePageTool<typeof clickSchema>(
  (args: ParsedArguments) => ({
    name: 'click',
    pageEffect: 'mutation',
    description: `Clicks on the provided element. With backgroundPopupUrl, synchronously activates a known preview button without pointer input, captures exactly one window.open(url, '_blank'), and opens its matching initial GET in an unowned, unselected background tab. No automatic retry or fallback; asynchronous opens, trusted-event controls, window handles and native form navigation are unsupported.`,
    annotations: {
      category: ToolCategory.INPUT,
      readOnlyHint: false,
    },
    schema: clickSchema,
    blockedByDialog: true,
    concurrency: 'page',
    verifyFilesSchema: {},
    handler: async (request, response, context) => {
      if (request.params.backgroundPopupUrl !== undefined) {
        if (request.params.dblClick || request.params.button === 'right') {
          throw new Error(
            'backgroundPopupUrl requires a single left activation.',
          );
        }
        if (args.javascriptEvaluation === false) {
          throw new Error(
            'backgroundPopupUrl requires JavaScript evaluation to be enabled.',
          );
        }
        const expected = validateBackgroundPopupUrl(
          request.params.backgroundPopupUrl,
        ).href;
        const captured = await request.page
          .capturePopupClick(request.params.uid)
          .catch(error =>
            handleInputLookupError(
              error,
              request.page,
              response,
              request.signal,
            ),
          );
        const pageId = await context.openBackgroundPopup(
          request.page.id,
          captured,
          expected,
        );
        response.appendResponseLine(
          `Opened background popup as page ${pageId} (unowned; not selected).`,
        );
        if (request.params.includeSnapshot) {
          response.includeSnapshot();
        }
        return;
      }
      const uid = request.params.uid;
      const aXNode = request.page.getAXNodeByUid(uid);
      const verb = clickVerb(request.params.dblClick, request.params.button);
      const shouldSelectNativeOption =
        !request.params.dblClick &&
        request.params.button !== 'right' &&
        aXNode?.role === 'option';
      const clickOptions = {
        button: request.params.button,
        count: request.params.dblClick ? 2 : 1,
        ownershipRevision: shouldSelectNativeOption
          ? undefined
          : await context.getNavigationOwnershipRevision(request.page.id),
      } satisfies ClickOptions;
      let observation: ClickObservation | undefined;
      if (!shouldSelectNativeOption) {
        observation = request.page.beginClick(clickOptions);
        response.setClickObservation(observation, request.signal);
      }
      try {
        using handle = await getInputHandle(
          uid,
          request.page,
          response,
          request.signal,
        );
        let pointerPhase: 'preparing' | 'sending' | undefined;
        try {
          const result = await request.page.waitForEventsAfterAction(
            async signal => {
              if (
                shouldSelectNativeOption &&
                (await selectNativeSelectOption(
                  handle,
                  signal,
                  request.page,
                  response,
                  request.signal,
                ))
              ) {
                return;
              }

              if (!observation) {
                clickOptions.ownershipRevision =
                  await context.getNavigationOwnershipRevision(request.page.id);
                observation = request.page.beginClick(clickOptions);
                response.setClickObservation(observation, request.signal);
              }
              const watching = observation;
              watching.preparing();
              pointerPhase = 'preparing';
              const {TimeoutError} = await loadBrowser();
              const deadline = new AbortController();
              const inputSignal = AbortSignal.any(
                request.signal
                  ? [signal, deadline.signal, request.signal]
                  : [signal, deadline.signal],
              );
              try {
                const timeoutMs = request.page.pptrPage.getDefaultTimeout();
                const inputDeadlineMs =
                  timeoutMs === 0 ? undefined : performance.now() + timeoutMs;
                const preparingObservation = watching.prepare(
                  handle,
                  inputSignal,
                );
                const ready = waitForClickTarget(handle, inputSignal, facts =>
                  watching.preparation(facts),
                );
                if (inputDeadlineMs === undefined) {
                  await raceWithSignal(ready, inputSignal);
                } else {
                  await raceWithTimeout(ready, {
                    timeoutMs: Math.max(0, inputDeadlineMs - performance.now()),
                    createError: () => new TimeoutError('Click timed out.'),
                    onTimeout: () => deadline.abort(),
                    signal: inputSignal,
                  });
                }
                await finishClickObservationPreparation(
                  watching,
                  preparingObservation,
                  inputSignal,
                  inputDeadlineMs,
                );
                inputSignal.throwIfAborted();
                pointerPhase = 'sending';
                watching.dispatch();
                // Отмена клиента не освобождает вкладку во время нативного ввода
                await raceWithSignal(
                  handle
                    .click({
                      count: request.params.dblClick ? 2 : 1,
                      button: request.params.button,
                    })
                    .then(() => watching.returned()),
                  signal,
                );
                pointerPhase = undefined;
              } catch (error) {
                await handleInputError(error, request.page, response, {
                  handle,
                  pointer: true,
                  signal,
                  cancelSignal: request.signal,
                });
              }
            },
          );
          observation?.complete();
          response.appendResponseLine(
            observation
              ? 'Native click input returned'
              : `Successfully ${verb} on the element`,
          );
          response.attachWaitForResult(result);
          if (request.params.includeSnapshot) {
            response.includeSnapshot();
          }
        } catch (error) {
          if (pointerPhase === 'preparing' && request.page.getDialog()) {
            throw new Error('A dialog interrupted click preparation.', {
              cause: error,
            });
          }
          await handleActionError(error, uid, request.page);
          response.appendResponseLine(
            observation
              ? 'Native click input was attempted; a dialog interrupted the action'
              : `The element was ${verb} and it opened a dialog.`,
          );
        }
      } finally {
        if (observation) {
          await observation.stop(request.signal);
          response.setClickDiagnostic(observation.finish());
        }
      }
    },
  }),
);

export const clickAt: PageToolFactory = definePageTool(() => ({
  name: 'click_at',
  pageEffect: 'mutation',
  description: `Clicks at the provided coordinates`,
  annotations: {
    category: ToolCategory.INPUT,
    readOnlyHint: false,
    conditions: ['experimentalVision'],
  },
  schema: {
    x: zod.number().describe('The x coordinate'),
    y: zod.number().describe('The y coordinate'),
    dblClick: dblClickSchema,
    button: buttonSchema,
    includeSnapshot: includeSnapshotSchema,
  },
  blockedByDialog: true,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const page = request.page;
    const result = await waitForEventsAfterRawInput(
      page,
      response,
      async () => {
        const options: MouseClickOptions = {
          count: request.params.dblClick ? 2 : 1,
        };
        if (request.params.button !== undefined) {
          options.button = request.params.button;
        }
        await page.pptrPage.mouse.click(
          request.params.x,
          request.params.y,
          options,
        );
      },
      {cancelSignal: request.signal},
    );
    if (!result) {
      response.appendResponseLine(
        request.params.dblClick
          ? `The double click at the coordinates opened a dialog.`
          : `The click at the coordinates opened a dialog.`,
      );
      return;
    }
    response.appendResponseLine(
      `Successfully ${clickVerb(request.params.dblClick, request.params.button)} at the coordinates`,
    );
    response.attachWaitForResult(result);
    if (request.params.includeSnapshot) {
      response.includeSnapshot();
    }
  },
}));

export const hover: PageToolFactory = definePageTool(() => ({
  name: 'hover',
  pageEffect: 'mutation',
  description: `Hover over the provided element`,
  annotations: {
    category: ToolCategory.INPUT,
    readOnlyHint: false,
  },
  schema: {
    uid: zod
      .string()
      .describe(
        'The uid of an element on the page from the page content snapshot',
      ),
    includeSnapshot: includeSnapshotSchema,
  },
  blockedByDialog: true,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const uid = request.params.uid;
    using handle = await getInputHandle(
      uid,
      request.page,
      response,
      request.signal,
    );
    try {
      const result = await request.page.waitForEventsAfterAction(
        async signal => {
          await handle
            .asLocator()
            .hover({signal})
            .catch(error =>
              handleInputError(error, request.page, response, {
                handle,
                pointer: true,
                signal,
                cancelSignal: request.signal,
              }),
            );
        },
      );
      response.appendResponseLine(`Successfully hovered over the element`);
      response.attachWaitForResult(result);
      if (request.params.includeSnapshot) {
        response.includeSnapshot();
      }
    } catch (error) {
      await handleActionError(error, uid, request.page);
      response.appendResponseLine(
        `The element was hovered and it opened a dialog.`,
      );
    }
  },
}));

// The AXNode for an option doesn't contain its `value`. We set text content of the option as value.
// If the form is a combobox, we need to find the correct option by its text value.
// To do that, loop through the children while checking which child's text matches the requested value (requested value is actually the text content).
// When the correct option is found, use the element handle to get the real value.
async function selectOption(
  handle: ElementHandle,
  aXNode: TextSnapshotNode,
  value: string,
  signal: AbortSignal,
  page: ContextPage,
  response: Response,
  cancelSignal?: AbortSignal,
): Promise<void> {
  let optionFound = false;
  for (const child of aXNode.children) {
    if (child.role === 'option' && child.name === value && child.value) {
      optionFound = true;
      using childHandle = await raceWithSignal(child.elementHandle(), signal);
      if (childHandle) {
        using childValueHandle = await raceWithSignal(
          childHandle.getProperty('value'),
          signal,
        );

        const childValue = await raceWithSignal(
          childValueHandle.jsonValue(),
          signal,
        );
        if (typeof childValue === 'string') {
          await handle
            .asLocator()
            .fill(childValue, {signal})
            .catch(error =>
              handleInputError(error, page, response, {
                handle,
                signal,
                cancelSignal,
              }),
            );
        }

        break;
      }
    }
  }
  if (!optionFound) {
    throw new Error(`Could not find option with text "${value}"`);
  }
}

function hasOptionChildren(aXNode: TextSnapshotNode): boolean {
  return aXNode.children.some(child => child.role === 'option');
}

/**
 * Fills one or more form elements and waits for resulting page events in a
 * single `waitForEventsAfterAction` call.
 * If an element opens a JavaScript dialog, returns the `interruptedUid` of that
 * element so the caller can report it without filling remaining elements.
 */
async function fillFormElements(
  elements: Array<{uid: string; value: string}>,
  page: ContextPage,
  response: Response,
  cancelSignal?: AbortSignal,
): Promise<{result?: WaitForEventsResult; interruptedUid?: string}> {
  let currentUid: string | undefined;
  try {
    const result = await page.waitForEventsAfterAction(async signal => {
      for (const {uid, value} of elements) {
        const previousUid = currentUid;
        currentUid = undefined;
        using handle = await raceWithSignal(
          getInputHandle(uid, page, response, cancelSignal),
          signal,
        ).catch(error => {
          if (signal.aborted && previousUid) {
            currentUid = previousUid;
          }
          throw error;
        });
        currentUid = uid;
        const aXNode = page.getAXNodeByUid(uid);
        // We assume that combobox needs to be handled as select if it has
        // role='combobox' and option children.
        if (aXNode && aXNode.role === 'combobox' && hasOptionChildren(aXNode)) {
          await raceWithSignal(
            selectOption(
              handle,
              aXNode,
              value,
              signal,
              page,
              response,
              cancelSignal,
            ),
            signal,
          );
        } else {
          const isToggle = await raceWithSignal(
            handle.evaluate(el => {
              if (el instanceof HTMLInputElement) {
                return el.type === 'checkbox' || el.type === 'radio';
              }
              const role = el.getAttribute('role');
              return (
                role === 'checkbox' || role === 'radio' || role === 'switch'
              );
            }),
            signal,
          );

          if (isToggle) {
            if (['true', 'false'].includes(value)) {
              await handle
                .asLocator()
                .fill(value === 'true', {signal})
                .catch(error =>
                  handleInputError(error, page, response, {
                    handle,
                    signal,
                    cancelSignal,
                  }),
                );
            } else {
              throw new Error(
                `Checkboxes, radio boxes and toggles require "true" or "false" value, but ${value} was used`,
              );
            }
          } else {
            // Increase timeout for longer input values.
            const timeoutPerChar = 10; // ms
            const fillTimeout =
              page.pptrPage.getDefaultTimeout() + value.length * timeoutPerChar;
            await handle
              .asLocator()
              .setTimeout(fillTimeout)
              .fill(value, {signal})
              .catch(error =>
                handleInputError(error, page, response, {
                  handle,
                  signal,
                  cancelSignal,
                }),
              );
          }
        }
        signal.throwIfAborted();
      }
    });
    return {result};
  } catch (error) {
    if (!currentUid) {
      throw error;
    }
    await handleActionError(error, currentUid, page);
    return {interruptedUid: currentUid};
  }
}

export const fill: PageToolFactory = definePageTool(() => ({
  name: 'fill',
  pageEffect: 'mutation',
  description: `Type text into an input, text area or select an option from a <select> element.`,
  annotations: {
    category: ToolCategory.INPUT,
    readOnlyHint: false,
  },
  schema: {
    uid: zod
      .string()
      .describe(
        'The uid of an element on the page from the page content snapshot',
      ),
    value: zod
      .string()
      .describe(
        'The value to fill in. "true" or "false" for checkboxes and toggles, "true" for radio buttons.',
      ),
    includeSnapshot: includeSnapshotSchema,
  },
  blockedByDialog: true,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const {result} = await fillFormElements(
      [{uid: request.params.uid, value: request.params.value}],
      request.page,
      response,
      request.signal,
    );
    if (!result) {
      response.appendResponseLine(
        `The element was filled out and it opened a dialog.`,
      );
      return;
    }
    response.appendResponseLine(`Successfully filled out the element`);
    response.attachWaitForResult(result);
    if (request.params.includeSnapshot) {
      response.includeSnapshot();
    }
  },
}));

export const typeText: PageToolFactory = definePageTool(() => ({
  name: 'type_text',
  pageEffect: 'mutation',
  description: `Type text using keyboard into a previously focused input`,
  annotations: {
    category: ToolCategory.INPUT,
    readOnlyHint: false,
  },
  schema: {
    text: zod.string().describe('The text to type'),
    submitKey: submitKeySchema,
  },
  blockedByDialog: true,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const page = request.page;
    const submitKey = request.params.submitKey;
    const result = await waitForEventsAfterRawInput(
      page,
      response,
      async () => {
        await page.pptrPage.keyboard.type(request.params.text);
        if (submitKey) {
          await page.pptrPage.keyboard.press(submitKey);
        }
      },
      {cancelSignal: request.signal},
    );
    const typed = `"${request.params.text}${submitKey ? ` + ${submitKey}` : ''}"`;
    if (!result) {
      response.appendResponseLine(`Typing text ${typed} opened a dialog.`);
      return;
    }
    response.appendResponseLine(`Typed text ${typed}`);
    response.attachWaitForResult(result);
  },
}));

export const drag: PageToolFactory = definePageTool(() => ({
  name: 'drag',
  pageEffect: 'mutation',
  description: `Drag an element onto another element`,
  annotations: {
    category: ToolCategory.INPUT,
    readOnlyHint: false,
  },
  schema: {
    from_uid: zod.string().describe('The uid of the element to drag'),
    to_uid: zod.string().describe('The uid of the element to drop into'),
    includeSnapshot: includeSnapshotSchema,
  },
  blockedByDialog: true,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    using fromHandle = await getInputHandle(
      request.params.from_uid,
      request.page,
      response,
      request.signal,
    );
    using toHandle = await getInputHandle(
      request.params.to_uid,
      request.page,
      response,
      request.signal,
    );

    let target = fromHandle;
    const result = await waitForEventsAfterRawInput(
      request.page,
      response,
      async () => {
        await fromHandle.drag(toHandle);
        await new Promise(resolve => setTimeout(resolve, 50));
        target = toHandle;
        await toHandle.drop(fromHandle);
      },
      {
        target: () => target,
        otherTarget: () => (target === fromHandle ? toHandle : undefined),
        cancelSignal: request.signal,
      },
    );
    if (!result) {
      response.appendResponseLine(
        `The element was dragged and it opened a dialog.`,
      );
      return;
    }
    response.appendResponseLine(`Successfully dragged an element`);
    response.attachWaitForResult(result);
    if (request.params.includeSnapshot) {
      response.includeSnapshot();
    }
  },
}));

export const fillForm: PageToolFactory = definePageTool(() => ({
  name: 'fill_form',
  pageEffect: 'mutation',
  description: `Fill out multiple form elements (inputs, selects, checkboxes, radios) at once. ALWAYS prefer this tool over multiple individual 'fill' or 'click' calls when interacting with forms. It is significantly faster, more reliable, and reduces turn count. Example: Fill username, password, and check "Remember Me" in one call.`,
  annotations: {
    category: ToolCategory.INPUT,
    readOnlyHint: false,
  },
  schema: {
    elements: zod
      .array(
        /* eslint-disable @devtools/enforce-zod-schema */
        zod
          .object({
            uid: zod.string().describe('The uid of the element to fill out'),
            value: zod
              .string()
              .describe(
                'Value for the element. "true" or "false" for checkboxes and toggles, "true" for radio buttons.',
              ),
          })
          .describe('An element to fill out'),
        /* eslint-enable @devtools/enforce-zod-schema */
      )
      .describe('Elements from snapshot to fill out.'),
    includeSnapshot: includeSnapshotSchema,
  },
  blockedByDialog: true,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const {result, interruptedUid} = await fillFormElements(
      request.params.elements,
      request.page,
      response,
      request.signal,
    );
    if (!result) {
      // The page is blocked by a dialog, so the remaining elements cannot be
      // filled out until it is handled.
      const hasRemainingElements =
        interruptedUid !== request.params.elements.at(-1)?.uid;
      response.appendResponseLine(
        `Filling out the element with uid ${interruptedUid} opened a dialog.${
          hasRemainingElements
            ? ' The remaining elements were not filled out.'
            : ''
        }`,
      );
      return;
    }
    response.appendResponseLine(`Successfully filled out the form`);
    response.attachWaitForResult(result);
    if (request.params.includeSnapshot) {
      response.includeSnapshot();
    }
  },
}));

export const uploadFile: PageToolFactory = definePageTool(() => ({
  name: 'upload_file',
  pageEffect: 'mutation',
  description: 'Upload a file through a provided element.',
  annotations: {
    category: ToolCategory.INPUT,
    readOnlyHint: false,
  },
  schema: {
    uid: zod
      .string()
      .describe(
        'The uid of the file input element or an element that will open file chooser on the page from the page content snapshot',
      ),
    filePaths: zod
      .array(zod.string())
      .min(1)
      .describe(
        'One or more files paths to upload. File paths have to be local to the browser instance (not the MCP).',
      ),
    includeSnapshot: includeSnapshotSchema,
  },
  blockedByDialog: true,
  concurrency: 'page',
  // We do not validate file paths for remote browser instances
  // because they are on the remote host and not accessed by the MCP server.
  verifyFilesSchema: {
    filePaths: {
      local: true,
      remote: false,
    },
  },
  handler: async (request, response) => {
    const {uid, filePaths} = request.params;
    using handle = await getInputHandle(
      uid,
      request.page,
      response,
      request.signal,
    );

    try {
      // Прокси тоже проходит прежнюю попытку uploadFile до открытия chooser.
      await Reflect.apply(handle.uploadFile, handle, filePaths);
    } catch (err) {
      // Puppeteer rejects multiple files for any element without the
      // `multiple` property, including chooser-opening proxy elements. Only
      // rethrow for real file inputs; proxies fall through to the file
      // chooser, which enforces the limit on the input it opens.
      if (
        err instanceof Error &&
        err.message.includes('Multiple file uploads') &&
        (await handle.evaluate(
          el => el instanceof HTMLInputElement && el.type === 'file',
        ))
      ) {
        await handleInputError(err, request.page, response, {
          handle,
          cancelSignal: request.signal,
        });
      }
      // Some sites use a proxy element to trigger file upload instead of
      // a type=file element. In this case, we want to default to
      // Page.waitForFileChooser() and upload the file this way.
      let fileChooser;
      const observation = new AbortController();
      try {
        [fileChooser] = await Promise.all([
          request.page.pptrPage.waitForFileChooser({timeout: 3000}),
          handle
            .asLocator()
            .click()
            .catch(error =>
              handleInputError(error, request.page, response, {
                handle,
                pointer: true,
                signal: observation.signal,
                cancelSignal: request.signal,
              }),
            ),
        ]);
      } catch (error) {
        throw new Error(
          'Failed to upload file. The element could not accept the file directly, and clicking it did not trigger a file chooser.',
          {cause: error},
        );
      } finally {
        observation.abort();
      }
      await fileChooser.accept(filePaths).catch(error =>
        handleInputError(error, request.page, response, {
          cancelSignal: request.signal,
        }),
      );
    }
    if (request.params.includeSnapshot) {
      response.includeSnapshot();
    }
    response.appendResponseLine(`File uploaded from ${filePaths.join(', ')}.`);
  },
}));

export const pressKey: PageToolFactory = definePageTool(() => ({
  name: 'press_key',
  pageEffect: 'mutation',
  description: `Press a key or key combination. Use this when other input methods like fill() cannot be used (e.g., keyboard shortcuts, navigation keys, or special key combinations). Note: On macOS, native <select> elements cannot be operated with ArrowDown/Enter via press_key; use fill() on the combobox or click() on the option instead.`,
  annotations: {
    category: ToolCategory.INPUT,
    readOnlyHint: false,
  },
  schema: {
    key: zod
      .string()
      .transform(zodTransform(parseKey))
      .describe(
        'A key or a combination (e.g., "Enter", "Control+A", "Control++", "Control+Shift+R"). Modifiers: Control, Shift, Alt, Meta',
      ),
    includeSnapshot: includeSnapshotSchema,
  },
  blockedByDialog: true,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const page = request.page;
    const [key, ...modifiers] = request.params.key;

    const result = await waitForEventsAfterRawInput(
      page,
      response,
      async () => {
        const heldModifiers: KeyInput[] = [];
        try {
          for (const modifier of modifiers) {
            await page.pptrPage.keyboard.down(modifier);
            heldModifiers.push(modifier);
          }
          await page.pptrPage.keyboard.press(key);
        } finally {
          // Отпускаем все нажатые модификаторы и при отказе следующих событий.
          for (const modifier of heldModifiers.toReversed()) {
            await page.pptrPage.keyboard.up(modifier);
          }
        }
      },
      {cancelSignal: request.signal},
    );

    const keys = [...modifiers, key].join('+');
    if (!result) {
      response.appendResponseLine(`Pressing the key ${keys} opened a dialog.`);
      return;
    }
    response.appendResponseLine(`Successfully pressed key: ${keys}`);
    response.attachWaitForResult(result);
    if (request.params.includeSnapshot) {
      response.includeSnapshot();
    }
  },
}));
