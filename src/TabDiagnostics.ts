// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

export type TabSide = 'first' | 'second';
export type TabActive = TabSide | 'other' | 'unknown';
export type TabFact = boolean | 'unknown';
export type TabState = 'visible' | 'hidden' | 'unknown';

const stages = [
  'setup',
  'availability',
  'validation',
  'queue',
  'connection',
  'admission',
  'execution',
  'eligibility',
  'ownership',
  'revision',
  'bridge',
  'create',
  'bind',
  'source',
  'liveness',
  'origin',
  'document',
  'navigate-first',
  'check-first',
  'navigate-second',
  'check-second',
  'observe',
  'arm',
  'dispatch',
  'visibility',
  'verify',
  'cleanup',
  'release',
  'response',
] as const;
export type TabDiagnosticStage = (typeof stages)[number];

const reasons = [
  'unknown',
  'invalid-arguments',
  'unavailable',
  'connection-failed',
  'admission-denied',
  'ownership-denied',
  'revision-changed',
  'pair-unavailable',
  'target-unavailable',
  'dialog',
  'origin-changed',
  'document-changed',
  'context-lost',
  'initial-visibility',
  'untrusted-event',
  'early-event',
  'unexpected-transition',
  'visibility-timeout',
  'cancelled',
  'deadline',
  'bridge-incompatible',
  'bridge-identity',
  'bridge-unavailable',
  'invalid-response',
  'api-failed',
  'window-changed',
  'window-focused',
  'window-minimized',
  'membership-changed',
  'active-mismatch',
  'external-activation',
  'external-created',
  'external-removed',
  'external-attached',
  'external-detached',
  'external-moved',
  'external-replaced',
  'external-loading',
  'external-discarded',
  'external-focus',
  'external-window-removed',
  'external-minimized',
  'activation-unconfirmed',
  'marker-changed',
  'wrong-source',
  'cleanup-failed',
] as const;
export type TabDiagnosticReason = (typeof reasons)[number];

const bridgeStages = [
  'preflight',
  'open-browser-session',
  'create-hidden-control',
  'inspect-hidden-control',
  'attach-hidden-control',
  'wait-hidden-control',
  'evaluate-hidden-control',
  'validate-hidden-control',
  'create',
  'activate',
  'verify',
  'discard',
  'finish',
  'bind-marker',
  'inspect-pair',
] as const;
export type TabBridgeStage = (typeof bridgeStages)[number];
export type TabBridgeMethod =
  'create' | 'activate' | 'verify' | 'discard' | 'finish';
const activeSides = ['first', 'second', 'other', 'unknown'] as const;
const visibilityStates = ['visible', 'hidden', 'unknown'] as const;
const eventTypes = [
  'activated',
  'created',
  'removed',
  'attached',
  'detached',
  'moved',
  'replaced',
  'loading',
  'discarded',
  'focus',
  'window-removed',
  'minimized',
] as const;

export interface TabWindowSnapshot {
  active: TabActive;
  tabCount?: number;
  firstPresent?: boolean;
  secondPresent?: boolean;
  focused?: boolean;
  minimized?: boolean;
}

export interface TabBridgeEvidence {
  method: TabBridgeMethod;
  chromeCall: TabFact;
  effect: TabFact;
  reason?: TabDiagnosticReason;
  snapshot?: TabWindowSnapshot;
  events: Array<{
    scope: 'markers' | 'pair';
    type: (typeof eventTypes)[number];
    side: TabActive;
    order: number;
    afterDispatch: boolean;
  }>;
  eventsTruncated: boolean;
}

export interface TabVisibilityEvidence {
  initial: TabState;
  expected: TabState;
  current: TabState;
  armed: boolean;
  confirmed: boolean;
  count: number;
  events: Array<{
    order: number;
    state: TabState;
    trusted: boolean;
    armed: boolean;
  }>;
  truncated: boolean;
  reason?: TabDiagnosticReason;
  lostAt?: 'prepare' | 'initial' | 'arm' | 'confirm' | 'dispose';
  sampledAt?: 'prepare' | 'initial' | 'arm' | 'confirm' | 'dispose';
  receiptOrder?: number;
}

type CleanupKind = 'observer' | 'marker' | 'bridge' | 'release' | 'snapshot';
type CleanupType =
  'error' | 'type' | 'range' | 'syntax' | 'aggregate' | 'unknown';
interface TimedCheck {
  value: boolean;
  stage: TabDiagnosticStage;
  atMs: number;
}
interface Navigation {
  state: 'started' | 'dom-ready';
  atMs: number;
  limitMs: number;
}

export interface TabDiagnostic {
  operation: 'open' | 'switch';
  status: 'refused' | 'uncertain';
  stage: TabDiagnosticStage;
  reason: TabDiagnosticReason;
  lastPassed?: TabDiagnosticStage;
  pair?: 'preserved' | 'invalidated' | 'not-created' | 'unknown';
  dispatch?: TabFact;
  chromeCall?: TabFact;
  effect?: TabFact;
  expected?: {active: TabActive; first: TabState; second: TabState};
  observed?: TabWindowSnapshot & {stage: TabDiagnosticStage; atMs: number};
  checks?: {
    first?: {live?: TimedCheck; origin?: TimedCheck; document?: TimedCheck};
    second?: {live?: TimedCheck; origin?: TimedCheck; document?: TimedCheck};
    ownership?: TimedCheck;
    revision?: TimedCheck;
  };
  navigation?: {first?: Navigation; second?: Navigation};
  visibility?: {first?: TabVisibilityEvidence; second?: TabVisibilityEvidence};
  bridge?: Partial<TabBridgeEvidence> & {stage: TabBridgeStage};
  elapsedMs?: number;
  limitMs?: number;
  phases?: Array<{
    stage: TabDiagnosticStage;
    bridgeStage?: TabBridgeStage;
    atMs: number;
    durationMs: number;
  }>;
  cleanup?: {
    count: number;
    errors: Array<{kind: CleanupKind; type: CleanupType; count: number}>;
  };
  remaining?: {pages: number; markers: number};
  truncated?: boolean;
}

// Читаем только собственные data-поля; даже вложенное наблюдение не вызывает getter.
export function tabData(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function choice<T extends string>(
  value: unknown,
  values: readonly T[],
): T | undefined {
  return values.find(item => item === value);
}
function integer(value: unknown, maximum = 255): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= maximum
  );
}
function fact(value: unknown): value is TabFact {
  return typeof value === 'boolean' || value === 'unknown';
}
function boundedItems(value: unknown, limit: number): unknown[] {
  const length = tabData(value, 'length');
  if (!integer(length, 2147483647) || !Array.isArray(value)) {
    return [];
  }
  const items: unknown[] = [];
  for (let index = 0; index < Math.min(length, limit); index++) {
    items.push(tabData(value, String(index)));
  }
  return items;
}
function overflow(value: unknown, limit: number): boolean {
  const length = tabData(value, 'length');
  return typeof length === 'number' && length > limit;
}
function readSnapshot(value: unknown): TabWindowSnapshot | undefined {
  const active = choice(tabData(value, 'active'), activeSides);
  if (!active) {
    return undefined;
  }
  const snapshot: TabWindowSnapshot = {active};
  const count = tabData(value, 'tabCount');
  if (integer(count)) {
    snapshot.tabCount = count;
  }
  for (const key of [
    'firstPresent',
    'secondPresent',
    'focused',
    'minimized',
  ] as const) {
    const field = tabData(value, key);
    if (typeof field === 'boolean') {
      snapshot[key] = field;
    }
  }
  return snapshot;
}

export function readBridgeEvidence(
  value: unknown,
  method: TabBridgeMethod,
): TabBridgeEvidence | undefined {
  const chromeCall = tabData(value, 'chromeCall');
  const effect = tabData(value, 'effect');
  if (
    tabData(value, 'method') !== method ||
    !fact(chromeCall) ||
    !fact(effect)
  ) {
    return undefined;
  }
  if (
    (method === 'verify' || method === 'finish') &&
    (chromeCall !== false || effect !== false)
  ) {
    return undefined;
  }
  if (
    (chromeCall === false && effect !== false) ||
    (effect === true && chromeCall !== true)
  ) {
    return undefined;
  }
  const rawEvents = tabData(value, 'events');
  const eventsTruncated = tabData(value, 'eventsTruncated');
  if (
    !integer(tabData(rawEvents, 'length'), 2147483647) ||
    !Array.isArray(rawEvents) ||
    typeof eventsTruncated !== 'boolean'
  ) {
    return undefined;
  }
  const evidence: TabBridgeEvidence = {
    method,
    chromeCall,
    effect,
    events: [],
    eventsTruncated,
  };
  const reason = choice(tabData(value, 'reason'), reasons);
  if (reason) {
    evidence.reason = reason;
  }
  const snapshot = readSnapshot(tabData(value, 'snapshot'));
  if (snapshot) {
    evidence.snapshot = snapshot;
  }
  const events = tabData(value, 'events');
  evidence.eventsTruncated ||= overflow(events, 16);
  const previous = {markers: 0, pair: 0};
  for (const item of boundedItems(events, 16)) {
    const scope = choice(tabData(item, 'scope'), ['markers', 'pair']);
    const type = choice(tabData(item, 'type'), eventTypes);
    const side = choice(tabData(item, 'side'), activeSides);
    const order = tabData(item, 'order');
    const afterDispatch = tabData(item, 'afterDispatch');
    if (
      !scope ||
      !type ||
      !side ||
      !integer(order) ||
      order <= previous[scope] ||
      typeof afterDispatch !== 'boolean'
    ) {
      evidence.eventsTruncated = true;
      continue;
    }
    previous[scope] = order;
    evidence.events.push({scope, type, side, order, afterDispatch});
  }
  return evidence;
}

export function readVisibilityEvidence(
  value: unknown,
): TabVisibilityEvidence | undefined {
  const initial = choice(tabData(value, 'initial'), visibilityStates);
  const expected = choice(tabData(value, 'expected'), visibilityStates);
  const current = choice(tabData(value, 'current'), visibilityStates);
  const armed = tabData(value, 'armed');
  const confirmed = tabData(value, 'confirmed');
  const count = tabData(value, 'count');
  if (
    !initial ||
    !expected ||
    !current ||
    typeof armed !== 'boolean' ||
    typeof confirmed !== 'boolean' ||
    !integer(count)
  ) {
    return undefined;
  }
  if (
    (initial === 'visible' && expected !== 'hidden') ||
    (initial === 'hidden' && expected !== 'visible')
  ) {
    return undefined;
  }
  const rawEvents = tabData(value, 'events');
  const truncated = tabData(value, 'truncated');
  if (
    !integer(tabData(rawEvents, 'length'), 2147483647) ||
    !Array.isArray(rawEvents) ||
    typeof truncated !== 'boolean'
  ) {
    return undefined;
  }
  const evidence: TabVisibilityEvidence = {
    initial,
    expected,
    current,
    armed,
    confirmed,
    count,
    events: [],
    truncated,
  };
  const reason = choice(tabData(value, 'reason'), reasons);
  if (reason) {
    evidence.reason = reason;
  }
  const events = tabData(value, 'events');
  evidence.truncated ||= overflow(events, 16);
  let previous = 0;
  for (const item of boundedItems(events, 16)) {
    const order = tabData(item, 'order');
    const state = choice(tabData(item, 'state'), visibilityStates);
    const trusted = tabData(item, 'trusted');
    const eventArmed = tabData(item, 'armed');
    if (
      !integer(order) ||
      order <= previous ||
      order > count ||
      !state ||
      typeof trusted !== 'boolean' ||
      typeof eventArmed !== 'boolean'
    ) {
      evidence.truncated = true;
      continue;
    }
    previous = order;
    evidence.events.push({order, state, trusted, armed: eventArmed});
  }
  evidence.truncated ||=
    count > 16 || evidence.events.length < Math.min(count, 16);
  return evidence;
}

const diagnostics = new WeakMap<object, TabDiagnostic>();
const failureReasons = new WeakMap<object, TabDiagnosticReason>();
export function markTabFailure<T extends Error>(
  error: T,
  reason: TabDiagnosticReason,
): T {
  failureReasons.set(error, reason);
  return error;
}
export function tabFailureReason(
  error: unknown,
): TabDiagnosticReason | undefined {
  let current = error;
  for (
    let depth = 0;
    depth < 8 && typeof current === 'object' && current !== null;
    depth++
  ) {
    const reason = failureReasons.get(current);
    if (reason) {
      return reason;
    }
    current = tabData(current, 'cause');
  }
  return undefined;
}
export function getTabDiagnostic(error: unknown): TabDiagnostic | undefined {
  return typeof error === 'object' && error !== null
    ? diagnostics.get(error)
    : undefined;
}

export function earlyTabDiagnostic(
  tool: string,
  stage: string,
): TabDiagnostic | undefined {
  if (tool !== 'open_tab_pair' && tool !== 'switch_tab') {
    return undefined;
  }
  const boundary = choice(stage, stages) ?? 'admission';
  const reason: Partial<Record<TabDiagnosticStage, TabDiagnosticReason>> = {
    setup: 'unavailable',
    availability: 'unavailable',
    validation: 'invalid-arguments',
    connection: 'connection-failed',
    admission: 'admission-denied',
    queue: 'admission-denied',
  };
  return {
    operation: tool === 'open_tab_pair' ? 'open' : 'switch',
    status: boundary === 'response' ? 'uncertain' : 'refused',
    stage: boundary,
    reason: reason[boundary] ?? 'unknown',
  };
}

export class TabDiagnostics {
  readonly data: TabDiagnostic;
  readonly #start = performance.now();
  #stage: TabDiagnosticStage = 'validation';
  #failed = false;
  #receiptOrder = 0;
  #phases: NonNullable<TabDiagnostic['phases']> = [];
  #currentPhase?: NonNullable<TabDiagnostic['phases']>[number];

  constructor(operation: 'open' | 'switch') {
    this.data = {
      operation,
      status: 'refused',
      stage: 'validation',
      reason: 'unknown',
      pair: operation === 'open' ? 'not-created' : 'unknown',
      dispatch: false,
      chromeCall: false,
      effect: false,
    };
  }

  #elapsed(): number {
    return Math.min(
      2147483647,
      Math.max(0, Math.floor(performance.now() - this.#start)),
    );
  }

  phase(stage: TabDiagnosticStage, limitMs?: number): void {
    this.#recordPhase(stage);
    this.#stage = stage;
    if (!this.#failed) {
      this.data.stage = stage;
      this.data.limitMs =
        limitMs === undefined
          ? undefined
          : Math.min(2147483647, Math.max(0, Math.floor(limitMs)));
    }
  }

  #recordPhase(stage: TabDiagnosticStage, bridgeStage?: TabBridgeStage): void {
    const atMs = this.#elapsed();
    const previous = this.#currentPhase;
    if (previous) {
      previous.durationMs = atMs - previous.atMs;
    }
    if (this.#phases.length < 32) {
      this.#currentPhase = {
        stage,
        ...(bridgeStage ? {bridgeStage} : {}),
        atMs,
        durationMs: 0,
      };
      this.#phases.push(this.#currentPhase);
    } else {
      this.#currentPhase = undefined;
      this.data.truncated = true;
    }
  }

  passed(stage: TabDiagnosticStage): void {
    this.data.lastPassed = stage;
  }

  fail(error: unknown, reason?: TabDiagnosticReason): void {
    if (!this.#failed) {
      this.#failed = true;
      this.data.stage = this.#stage;
      const boundaryReasons: Partial<
        Record<TabDiagnosticStage, TabDiagnosticReason>
      > = {
        validation: 'invalid-arguments',
        eligibility: 'unavailable',
        ownership: 'ownership-denied',
        revision: 'revision-changed',
        source: 'pair-unavailable',
        bridge: 'bridge-unavailable',
        cleanup: 'cleanup-failed',
        release: 'cleanup-failed',
      };
      this.data.reason =
        reason ??
        tabFailureReason(error) ??
        boundaryReasons[this.#stage] ??
        'unknown';
    }
  }

  dispatched(): void {
    this.data.dispatch = true;
    this.data.chromeCall = 'unknown';
    this.data.effect = 'unknown';
  }

  bridgeStage(stage: TabBridgeStage): void {
    this.#recordPhase(this.#stage, stage);
    this.data.bridge ??= {stage};
    this.data.bridge.stage = stage;
  }

  observedActive(active: TabActive): void {
    this.data.observed = {active, stage: this.#stage, atMs: this.#elapsed()};
  }
  receiveBridge(
    evidence: TabBridgeEvidence | undefined,
    stage: TabBridgeStage,
  ): void {
    if (!evidence) {
      return;
    }
    this.#mergeNativeEvents(evidence);
    this.data.bridge = {...evidence, stage};
    if (evidence.method === 'create' || evidence.method === 'activate') {
      this.data.chromeCall = evidence.chromeCall;
      this.data.effect = evidence.effect;
    }
    if (evidence.snapshot) {
      this.data.observed = {
        ...evidence.snapshot,
        stage: this.#stage,
        atMs: this.#elapsed(),
      };
    }
    this.data.truncated ||= evidence.eventsTruncated;
  }

  receiveTeardown(value: unknown): void {
    const evidence = readBridgeEvidence(value, 'finish');
    if (!evidence) {
      return;
    }
    this.#mergeNativeEvents(evidence);
    this.data.bridge ??= {stage: 'finish'};
    this.data.bridge.events = evidence.events;
    this.data.bridge.eventsTruncated = evidence.eventsTruncated;
    this.data.bridge.reason ??= evidence.reason;
    this.data.truncated ||= evidence.eventsTruncated;
  }

  #mergeNativeEvents(evidence: TabBridgeEvidence): void {
    const previous = this.data.bridge;
    if (!previous?.events) {
      return;
    }
    const events = previous.events;
    for (const event of evidence.events) {
      if (
        events.some(
          known => known.scope === event.scope && known.order === event.order,
        )
      ) {
        continue;
      }
      if (events.length < 16) {
        events.push(event);
      } else {
        evidence.eventsTruncated = true;
      }
    }
    evidence.events = events;
    evidence.eventsTruncated ||= previous.eventsTruncated === true;
  }

  visibility(side: TabSide, evidence: TabVisibilityEvidence): void {
    this.data.visibility ??= {};
    const previous = this.data.visibility[side];
    if (previous?.receiptOrder !== undefined) {
      evidence.receiptOrder = previous.receiptOrder;
    } else if (evidence.confirmed) {
      evidence.receiptOrder = Math.min(255, ++this.#receiptOrder);
    }
    this.data.visibility[side] = evidence;
    this.data.truncated ||= evidence.truncated;
  }

  check(
    kind: 'live' | 'origin' | 'document',
    side: TabSide,
    value: boolean,
  ): void {
    this.data.checks ??= {};
    const checks = (this.data.checks[side] ??= {});
    checks[kind] = {value, stage: this.#stage, atMs: this.#elapsed()};
  }

  owned(kind: 'ownership' | 'revision', value: boolean): void {
    this.data.checks ??= {};
    this.data.checks[kind] = {value, stage: this.#stage, atMs: this.#elapsed()};
  }

  navigate(side: TabSide, state: Navigation['state'], limitMs: number): void {
    this.data.navigation ??= {};
    this.data.navigation[side] = {
      state,
      atMs: this.#elapsed(),
      limitMs: Math.min(2147483647, Math.max(0, Math.floor(limitMs))),
    };
  }

  cleanup(error: unknown, kind: CleanupKind): void {
    const type = cleanupType(error);
    const cleanup = (this.data.cleanup ??= {count: 0, errors: []});
    if (cleanup.count === 255) {
      this.data.truncated = true;
    }
    cleanup.count = Math.min(255, cleanup.count + 1);
    const entry = cleanup.errors.find(
      entry => entry.kind === kind && entry.type === type,
    );
    if (entry) {
      entry.count = Math.min(255, entry.count + 1);
    } else {
      cleanup.errors.push({kind, type, count: 1});
    }
  }

  finish(status: TabDiagnostic['status']): TabDiagnostic {
    const elapsedMs = this.#elapsed();
    const previous = this.#currentPhase;
    if (previous) {
      previous.durationMs = elapsedMs - previous.atMs;
    }
    return {
      ...this.data,
      status,
      elapsedMs,
      phases: this.#phases.map(phase => ({...phase})),
      truncated: this.data.truncated === true,
    };
  }

  attach(error: unknown, status: TabDiagnostic['status']): TabDiagnostic {
    this.fail(error);
    const report = this.finish(status);
    if (typeof error === 'object' && error !== null) {
      diagnostics.set(error, report);
    }
    return report;
  }
}

function cleanupType(error: unknown): CleanupType {
  if (error instanceof AggregateError) {
    return 'aggregate';
  }
  if (error instanceof TypeError) {
    return 'type';
  }
  if (error instanceof RangeError) {
    return 'range';
  }
  if (error instanceof SyntaxError) {
    return 'syntax';
  }
  return error instanceof Error ? 'error' : 'unknown';
}
