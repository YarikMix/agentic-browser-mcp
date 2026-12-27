// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

export type ClickRelation =
  'target' | 'descendant' | 'label' | 'control' | 'form' | 'other' | 'unknown';
export type ClickSubmitter = 'target' | 'control' | 'other' | 'none';
export type ClickEventType =
  | 'pointerdown'
  | 'pointerup'
  | 'pointercancel'
  | 'mousedown'
  | 'mouseup'
  | 'click'
  | 'dblclick'
  | 'auxclick'
  | 'contextmenu'
  | 'focus'
  | 'blur'
  | 'input'
  | 'change'
  | 'invalid'
  | 'submit';
export interface ClickAfterFacts {
  connected: boolean;
  focused: boolean;
  documentFocused: boolean;
}
export interface ClickTargetFacts {
  kind?:
    'button' | 'input' | 'select' | 'textarea' | 'label' | 'link' | 'other';
  controlType?: 'submit' | 'reset' | 'button' | 'other';
  connected?: boolean;
  enabled?: boolean;
  stable?: boolean;
  scrolled?: boolean;
  visibility?: 'visible' | 'hidden';
  focused?: boolean;
  documentFocused?: boolean;
  hit?: ClickRelation;
  after?: ClickAfterFacts;
}
type ClickFormLink =
  | {associated: false; submitControl: false}
  | {associated: true; submitControl: boolean};
export type ClickFormFacts =
  | {
      associated: false;
      submitControl: false;
      invalid?: never;
      submitObserved?: never;
      submitter?: never;
      trusted?: never;
      defaultPrevented?: never;
    }
  | {
      associated: true;
      submitControl: boolean;
      invalid?: true;
      submitObserved?: true;
      submitter?: ClickSubmitter;
      trusted?: boolean;
      defaultPrevented?: boolean;
    };
interface ClickEventFacts {
  order: number;
  target: ClickRelation;
  elapsedMs: number;
  trusted: boolean;
  cancelable: boolean;
  button?: -1 | 0 | 1 | 2 | 3 | 4;
  count?: number;
}
export type ClickDomEvent = ClickEventFacts &
  (
    | {phase: 'capture'; defaultPrevented?: true; bubbleObserved?: never}
    | {phase: 'bubble'; defaultPrevented?: true; bubbleObserved: true}
    | {phase: 'complete'; defaultPrevented: boolean; bubbleObserved?: true}
  ) &
  (
    | {type: 'submit'; submitter: ClickSubmitter}
    | {type: Exclude<ClickEventType, 'submit'>; submitter?: never}
  );
export type ClickObservationMessage =
  | {
      kind: 'state';
      target: ClickTargetFacts;
      form?: ClickFormLink;
      partial: boolean;
    }
  | {kind: 'event'; event: ClickDomEvent}
  | ({kind: 'settled'; order: number} & (
      | {phase: 'bubble'; defaultPrevented?: true}
      | {phase: 'complete'; defaultPrevented: boolean}
    ))
  | {kind: 'overflow'; dropped: number}
  | {kind: 'after'; target: ClickAfterFacts}
  | {kind: 'lost'};

function fields(
  value: unknown,
  allowed: readonly string[],
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(key => allowed.includes(key))
  );
}

function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return typeof value === 'string' && allowed.some(item => item === value);
}

function afterFacts(value: unknown): ClickAfterFacts | undefined {
  if (
    !fields(value, ['connected', 'focused', 'documentFocused']) ||
    typeof value.connected !== 'boolean' ||
    typeof value.focused !== 'boolean' ||
    typeof value.documentFocused !== 'boolean'
  ) {
    return undefined;
  }
  return {
    connected: value.connected,
    focused: value.focused,
    documentFocused: value.documentFocused,
  };
}

function targetFacts(value: unknown): ClickTargetFacts | undefined {
  if (
    !fields(value, [
      'kind',
      'controlType',
      'connected',
      'enabled',
      'visibility',
      'focused',
      'documentFocused',
      'hit',
    ]) ||
    !oneOf(value.kind, [
      'button',
      'input',
      'select',
      'textarea',
      'label',
      'link',
      'other',
    ]) ||
    !oneOf(value.controlType, ['submit', 'reset', 'button', 'other']) ||
    !oneOf(value.visibility, ['visible', 'hidden']) ||
    typeof value.connected !== 'boolean' ||
    typeof value.enabled !== 'boolean' ||
    typeof value.focused !== 'boolean' ||
    typeof value.documentFocused !== 'boolean' ||
    !oneOf(value.hit, [
      'target',
      'descendant',
      'label',
      'control',
      'form',
      'other',
      'unknown',
    ])
  ) {
    return undefined;
  }
  return {
    kind: value.kind,
    controlType: value.controlType,
    visibility: value.visibility,
    hit: value.hit,
    connected: value.connected,
    enabled: value.enabled,
    focused: value.focused,
    documentFocused: value.documentFocused,
  };
}

// Единственная граница недоверенного JSON, без копирования произвольных полей
export function readClickObservationMessage(
  payload: string,
): ClickObservationMessage | undefined {
  if (payload.length > 8192) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (
    !fields(value, [
      'kind',
      'target',
      'form',
      'partial',
      'event',
      'order',
      'phase',
      'defaultPrevented',
      'dropped',
    ])
  ) {
    return undefined;
  }
  if (value.kind === 'lost' && fields(value, ['kind'])) {
    return {kind: 'lost'};
  }
  if (value.kind === 'after' && fields(value, ['kind', 'target'])) {
    const target = afterFacts(value.target);
    return target ? {kind: 'after', target} : undefined;
  }
  if (
    value.kind === 'overflow' &&
    fields(value, ['kind', 'dropped']) &&
    integer(value.dropped, 1, 65535)
  ) {
    return {kind: 'overflow', dropped: value.dropped};
  }
  if (
    value.kind === 'state' &&
    fields(value, ['kind', 'target', 'form', 'partial'])
  ) {
    const target = targetFacts(value.target);
    const form = value.form;
    if (!target || typeof value.partial !== 'boolean') {
      return undefined;
    }
    if (form === undefined) {
      return {kind: 'state', target, partial: value.partial};
    }
    if (
      !fields(form, ['associated', 'submitControl']) ||
      typeof form.associated !== 'boolean' ||
      typeof form.submitControl !== 'boolean' ||
      (!form.associated && form.submitControl)
    ) {
      return undefined;
    }
    const link: ClickFormLink = form.associated
      ? {associated: true, submitControl: form.submitControl}
      : {associated: false, submitControl: false};
    return {kind: 'state', target, form: link, partial: value.partial};
  }
  if (
    value.kind === 'settled' &&
    fields(value, ['kind', 'order', 'phase', 'defaultPrevented']) &&
    integer(value.order, 1, 32) &&
    oneOf(value.phase, ['bubble', 'complete'])
  ) {
    if (value.phase === 'complete') {
      if (typeof value.defaultPrevented !== 'boolean') {
        return undefined;
      }
      return {
        kind: 'settled',
        order: value.order,
        phase: 'complete',
        defaultPrevented: value.defaultPrevented,
      };
    }
    if (
      value.defaultPrevented !== undefined &&
      value.defaultPrevented !== true
    ) {
      return undefined;
    }
    return {
      kind: 'settled',
      order: value.order,
      phase: 'bubble',
      ...(value.defaultPrevented === true ? {defaultPrevented: true} : {}),
    };
  }
  if (value.kind !== 'event' || !fields(value, ['kind', 'event'])) {
    return undefined;
  }
  const event = value.event;
  if (
    !fields(event, [
      'order',
      'type',
      'target',
      'elapsedMs',
      'trusted',
      'cancelable',
      'phase',
      'defaultPrevented',
      'button',
      'count',
      'submitter',
    ]) ||
    !integer(event.order, 1, 32) ||
    !integer(event.elapsedMs, 0, 86400000) ||
    !oneOf(event.type, [
      'pointerdown',
      'pointerup',
      'pointercancel',
      'mousedown',
      'mouseup',
      'click',
      'dblclick',
      'auxclick',
      'contextmenu',
      'focus',
      'blur',
      'input',
      'change',
      'invalid',
      'submit',
    ]) ||
    !oneOf(event.target, [
      'target',
      'descendant',
      'label',
      'control',
      'form',
      'other',
      'unknown',
    ]) ||
    typeof event.trusted !== 'boolean' ||
    typeof event.cancelable !== 'boolean' ||
    event.phase !== 'capture' ||
    (event.defaultPrevented !== undefined && event.defaultPrevented !== true) ||
    (event.defaultPrevented === true && !event.cancelable) ||
    (event.button !== undefined && !integer(event.button, -1, 4)) ||
    (event.count !== undefined && !integer(event.count, 0, 65535)) ||
    (event.submitter !== undefined &&
      (event.type !== 'submit' ||
        !oneOf(event.submitter, ['target', 'control', 'other', 'none']))) ||
    (event.type === 'submit' && event.submitter === undefined)
  ) {
    return undefined;
  }
  const result: ClickEventFacts & {
    phase: 'capture';
    defaultPrevented?: true;
  } = {
    order: event.order,
    target: event.target,
    elapsedMs: event.elapsedMs,
    trusted: event.trusted,
    cancelable: event.cancelable,
    phase: 'capture',
  };
  if (event.defaultPrevented === true) {
    result.defaultPrevented = true;
  }
  if (
    event.button === -1 ||
    event.button === 0 ||
    event.button === 1 ||
    event.button === 2 ||
    event.button === 3 ||
    event.button === 4
  ) {
    result.button = event.button;
  }
  if (typeof event.count === 'number') {
    result.count = event.count;
  }
  if (event.type === 'submit') {
    if (!oneOf(event.submitter, ['target', 'control', 'other', 'none'])) {
      return undefined;
    }
    return {
      kind: 'event',
      event: {...result, type: 'submit', submitter: event.submitter},
    };
  }
  return {kind: 'event', event: {...result, type: event.type}};
}

// Функция целиком сериализуется в существующий изолированный контекст узла
export function installClickObservation(
  node: Element,
  bindingName: string,
  expiresAt: number,
): {arm(): void; stop(): void} {
  const sink: unknown = Reflect.get(globalThis, bindingName);
  const doc = node.ownerDocument;
  const view = doc.defaultView;
  const root = node.getRootNode();
  const partial =
    root !== doc || node.shadowRoot !== null || view !== view?.top;
  let control: Element | null = node;
  let form: HTMLFormElement | null = null;
  let submitControl = false;
  const roots: EventTarget[] = [];
  if (view) {
    roots.push(view);
  }
  if (root instanceof ShadowRoot) {
    roots.push(root);
  }
  const events: Array<{event: Event; record: ClickDomEvent}> = [];
  const pending = new Set<ReturnType<typeof setTimeout>>();
  let armed = false;
  let stopped = false;
  let startedAt = 0;
  let dropped = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const types: ClickEventType[] = [
    'pointerdown',
    'pointerup',
    'pointercancel',
    'mousedown',
    'mouseup',
    'click',
    'dblclick',
    'auxclick',
    'contextmenu',
    'focus',
    'blur',
    'input',
    'change',
    'invalid',
    'submit',
  ];
  const send = (message: ClickObservationMessage): void => {
    if (typeof sink === 'function') {
      sink(JSON.stringify(message));
    }
  };
  const relation = (recipient: EventTarget | null): ClickRelation => {
    if (!(recipient instanceof Node)) {
      return 'unknown';
    }
    if (recipient instanceof Element && recipient.shadowRoot) {
      return 'unknown';
    }
    if (recipient === node) {
      return 'target';
    }
    if (node.contains(recipient)) {
      return 'descendant';
    }
    if (control !== node && control?.contains(recipient)) {
      return 'control';
    }
    if (
      recipient instanceof Element &&
      recipient.closest('label')?.control === node
    ) {
      return 'label';
    }
    if (
      form &&
      (recipient === form ||
        ((recipient instanceof HTMLInputElement ||
          recipient instanceof HTMLButtonElement ||
          recipient instanceof HTMLSelectElement ||
          recipient instanceof HTMLTextAreaElement) &&
          recipient.form === form))
    ) {
      return 'form';
    }
    return 'other';
  };
  const state = (): void => {
    const candidate = node.closest('button, input, select, textarea, label');
    control = candidate ?? node;
    if (candidate instanceof HTMLLabelElement) {
      control = candidate.control;
    }
    let knownForm = false;
    if (
      control instanceof HTMLButtonElement ||
      control instanceof HTMLInputElement ||
      control instanceof HTMLSelectElement ||
      control instanceof HTMLTextAreaElement
    ) {
      form = control.form;
      knownForm = true;
    } else if (node instanceof HTMLFormElement) {
      form = node;
      knownForm = true;
    } else {
      form = null;
      knownForm =
        node instanceof HTMLAnchorElement ||
        (candidate instanceof HTMLLabelElement && control === null);
    }
    submitControl =
      form !== null &&
      ((control instanceof HTMLButtonElement && control.type === 'submit') ||
        (control instanceof HTMLInputElement &&
          (control.type === 'submit' || control.type === 'image')));
    let kind: NonNullable<ClickTargetFacts['kind']> = 'other';
    if (node instanceof HTMLButtonElement) {
      kind = 'button';
    } else if (node instanceof HTMLInputElement) {
      kind = 'input';
    } else if (node instanceof HTMLSelectElement) {
      kind = 'select';
    } else if (node instanceof HTMLTextAreaElement) {
      kind = 'textarea';
    } else if (node instanceof HTMLLabelElement) {
      kind = 'label';
    } else if (node instanceof HTMLAnchorElement) {
      kind = 'link';
    }
    let controlType: NonNullable<ClickTargetFacts['controlType']> = 'other';
    if (
      control instanceof HTMLButtonElement ||
      control instanceof HTMLInputElement
    ) {
      if (
        control.type === 'submit' ||
        control.type === 'reset' ||
        control.type === 'button'
      ) {
        controlType = control.type;
      }
    }
    const rect = node.getBoundingClientRect();
    let hit: ClickRelation = 'unknown';
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      node.getClientRects().length === 1 &&
      root === doc &&
      view === view?.top
    ) {
      const recipient = doc.elementFromPoint(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
      );
      if (recipient && !recipient.shadowRoot) {
        hit = relation(recipient);
      }
    }
    let link: ClickFormLink | undefined;
    if (knownForm) {
      link = form
        ? {associated: true, submitControl}
        : {associated: false, submitControl: false};
    }
    send({
      kind: 'state',
      target: {
        kind,
        controlType,
        connected: node.isConnected,
        enabled: !node.matches(':disabled'),
        visibility: doc.visibilityState === 'visible' ? 'visible' : 'hidden',
        focused: doc.activeElement === node || node.contains(doc.activeElement),
        documentFocused: doc.hasFocus(),
        hit,
      },
      ...(link ? {form: link} : {}),
      partial: partial || !knownForm,
    });
  };
  const settle = (entry: {event: Event; record: ClickDomEvent}): void => {
    if (
      entry.event.eventPhase !== Event.NONE ||
      entry.record.phase === 'complete'
    ) {
      return;
    }
    entry.record = {
      ...entry.record,
      phase: 'complete',
      defaultPrevented: entry.event.defaultPrevented,
    };
    send({
      kind: 'settled',
      order: entry.record.order,
      phase: 'complete',
      defaultPrevented: entry.event.defaultPrevented,
    });
  };
  const capture = (event: Event): void => {
    if (!armed || stopped) {
      return;
    }
    if (Date.now() >= expiresAt || doc !== document) {
      stop();
      send({kind: 'lost'});
      return;
    }
    if (root instanceof ShadowRoot && event.target === root.host) {
      return;
    }
    if (events.some(entry => entry.event === event)) {
      return;
    }
    if (events.length === 32) {
      dropped = Math.min(65535, dropped + 1);
      if (dropped === 1) {
        send({kind: 'overflow', dropped});
      }
      return;
    }
    const type = types.find(type => type === event.type);
    if (!type) {
      return;
    }
    const recipient = event.target;
    const facts: ClickEventFacts & {
      phase: 'capture';
      defaultPrevented?: true;
    } = {
      order: events.length + 1,
      target:
        type === 'submit' && form !== null && recipient === form
          ? 'form'
          : relation(recipient),
      elapsedMs: Math.min(
        86400000,
        Math.max(0, Math.floor(performance.now() - startedAt)),
      ),
      trusted: event.isTrusted,
      cancelable: event.cancelable,
      phase: 'capture',
    };
    if (event.defaultPrevented) {
      facts.defaultPrevented = true;
    }
    if (event instanceof MouseEvent) {
      const button = event.button;
      if (
        button === -1 ||
        button === 0 ||
        button === 1 ||
        button === 2 ||
        button === 3 ||
        button === 4
      ) {
        facts.button = button;
      }
      if (Number.isInteger(event.detail) && event.detail >= 0) {
        facts.count = Math.min(65535, event.detail);
        if (event.detail > 65535) {
          send({kind: 'overflow', dropped: 1});
        }
      }
    }
    let record: ClickDomEvent;
    if (type === 'submit') {
      if (!(event instanceof SubmitEvent)) {
        return;
      }
      let submitter: ClickSubmitter = 'other';
      if (event.submitter === node) {
        submitter = 'target';
      } else if (control !== node && event.submitter === control) {
        submitter = 'control';
      } else if (event.submitter === null) {
        submitter = 'none';
      }
      record = {...facts, type, submitter};
    } else {
      record = {...facts, type};
    }
    const entry = {event, record};
    events.push(entry);
    send({kind: 'event', event: record});
    const timer = setTimeout(() => {
      pending.delete(timer);
      if (!stopped) {
        settle(entry);
      }
    }, 0);
    pending.add(timer);
  };
  const bubble = (event: Event): void => {
    const entry = events.find(entry => entry.event === event);
    if (!entry || stopped || entry.record.phase === 'complete') {
      return;
    }
    entry.record = {...entry.record, phase: 'bubble', bubbleObserved: true};
    if (event.defaultPrevented) {
      entry.record.defaultPrevented = true;
    }
    send({
      kind: 'settled',
      order: entry.record.order,
      phase: 'bubble',
      ...(event.defaultPrevented ? {defaultPrevented: true} : {}),
    });
  };
  const lost = (): void => {
    if (!stopped) {
      stop();
      send({kind: 'lost'});
    }
  };
  function stop(): void {
    if (stopped) {
      return;
    }
    for (const entry of events) {
      if (entry.record.phase !== 'complete') {
        settle(entry);
      }
    }
    stopped = true;
    for (const target of roots) {
      for (const type of types) {
        target.removeEventListener(type, capture, true);
        target.removeEventListener(type, bubble);
      }
    }
    view?.removeEventListener('pagehide', lost, true);
    for (const timer of pending) {
      clearTimeout(timer);
    }
    pending.clear();
    clearTimeout(expiry);
    if (doc === document) {
      send({
        kind: 'after',
        target: {
          connected: node.isConnected,
          focused:
            doc.activeElement === node || node.contains(doc.activeElement),
          documentFocused: doc.hasFocus(),
        },
      });
    }
    Reflect.deleteProperty(globalThis, bindingName);
    events.length = 0;
  }
  if (
    typeof sink !== 'function' ||
    Date.now() >= expiresAt ||
    doc !== document
  ) {
    stop();
    throw new Error('Click observation unavailable');
  }
  for (const target of roots) {
    for (const type of types) {
      target.addEventListener(type, capture, {capture: true, passive: true});
      target.addEventListener(type, bubble, {passive: true});
    }
  }
  view?.addEventListener('pagehide', lost, {capture: true, passive: true});
  expiry = setTimeout(
    lost,
    Math.min(60000, Math.max(0, expiresAt - Date.now())),
  );
  state();
  return {
    arm(): void {
      if (stopped) {
        throw new Error('Click observation expired');
      }
      startedAt = performance.now();
      armed = true;
      state();
    },
    stop,
  };
}
