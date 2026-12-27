// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {randomUUID} from 'node:crypto';

import {
  ClickNetwork,
  type ClickNetworkFacts,
  type ClickEffects,
  type ClickLateFacts,
} from './ClickNetwork.js';
import {
  CdpFrame,
  CDPSessionEvent,
  type BrowserCDPSession,
  type ElementHandle,
  type Page,
  type Protocol,
} from './third_party/browser.js';
import {
  installClickObservation,
  readClickObservationMessage,
  type ClickDomEvent,
  type ClickFormFacts,
  type ClickTargetFacts,
} from './utils/clickObservation.js';
import {raceWithTimeout} from './utils/raceWithTimeout.js';

export type {
  ClickDomEvent,
  ClickFormFacts,
  ClickTargetFacts,
} from './utils/clickObservation.js';

export type ClickAdmissionStage =
  | 'setup'
  | 'availability'
  | 'queue'
  | 'validation'
  | 'admission'
  | 'connection'
  | 'page-initialization'
  | 'resolve'
  | 'preparation';
export type ClickDelivery =
  'observed' | 'other-target' | 'partial' | 'not-observed' | 'unknown';
interface ClickFacts {
  readonly button?: 'left' | 'right';
  readonly count?: 1 | 2;
  readonly target?: Readonly<ClickTargetFacts>;
  readonly form?: Readonly<ClickFormFacts>;
  readonly elapsedMs?: number;
  readonly incomplete?: true;
  readonly truncated?: true;
  readonly network?: ClickNetworkFacts;
  readonly effects?: ClickEffects;
  readonly late?: ClickLateFacts;
}
type ClickDispatchProgress =
  | {readonly stage: 'dispatch'; readonly dispatch: 'attempted'}
  | {readonly stage: 'wait' | 'complete'; readonly dispatch: 'returned'};
export type ClickDiagnostic = ClickFacts &
  (
    | {
        readonly stage: ClickAdmissionStage;
        readonly dispatch: 'not-sent';
        readonly delivery: 'unknown';
        readonly events?: never;
      }
    | (ClickDispatchProgress & {
        readonly delivery: ClickDelivery;
        readonly events?: ReadonlyArray<Readonly<ClickDomEvent>>;
      })
    | {
        readonly stage: 'response' | 'unknown';
        readonly dispatch: 'unknown';
        readonly delivery: 'unknown';
        readonly events?: never;
      }
  );
export interface ClickOptions {
  button?: 'left' | 'right';
  count: 1 | 2;
  ownershipRevision?: string;
}
interface ClickSource {
  session: BrowserCDPSession;
  contextId: number;
  current(): boolean;
  targetObjectId?: string;
  observerObjectId?: string;
}

export class ClickObservation {
  readonly #name = `__agenticClick_${randomUUID().replaceAll('-', '')}`;
  readonly #startedAt = performance.now();
  readonly #cancel = new AbortController();
  readonly #events: ClickDomEvent[] = [];
  #source?: ClickSource;
  #stage: ClickAdmissionStage | 'dispatch' | 'wait' | 'complete' = 'resolve';
  #dispatch: 'not-sent' | 'attempted' | 'returned' = 'not-sent';
  #target?: ClickTargetFacts;
  #form?: ClickFormFacts;
  #submitOrder?: number;
  #incomplete = false;
  #truncated = false;
  #available = false;
  #armed = false;
  #collecting = false;
  #closedDom = false;
  #messages = 0;
  #expiry?: NodeJS.Timeout;
  #report?: ClickDiagnostic;
  #network = new ClickNetwork();
  #networkPrepared = false;
  #disposed = false;
  #deliverySignal?: AbortSignal;

  constructor(
    readonly options: ClickOptions,
    readonly environment?: {page: Page; javascriptEvaluation: boolean},
  ) {}

  bindCancellation(signal?: AbortSignal): void {
    this.completeDelivery();
    if (this.#disposed) {
      return;
    }
    this.#deliverySignal = signal;
    signal?.addEventListener('abort', this.#onCanceled, {once: true});
    if (signal?.aborted) {
      this.dispose();
    }
  }

  completeDelivery(): void {
    this.#deliverySignal?.removeEventListener('abort', this.#onCanceled);
    this.#deliverySignal = undefined;
  }

  readonly #onCanceled = (): void => {
    this.dispose();
  };

  preparing(): void {
    this.#stage = 'preparation';
  }

  preparation(facts: {stable?: boolean; scrolled?: boolean}): void {
    this.#target = {...this.#target, ...facts};
  }

  async prepare(
    handle: ElementHandle<Element>,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.#disposed) {
      return;
    }
    try {
      const page = this.environment?.page;
      const frame = handle.frame;
      if (!page || !(frame instanceof CdpFrame) || frame.page() !== page) {
        return;
      }
      if (!this.#networkPrepared) {
        this.#networkPrepared = true;
        const session = frame._client();
        const frameId = frame._id;
        const loaderId = frame._loaderId;
        const mainFrame = page.mainFrame();
        const mainLoader =
          mainFrame instanceof CdpFrame ? mainFrame._loaderId : undefined;
        const mainFrameId =
          mainFrame instanceof CdpFrame ? mainFrame._id : undefined;
        const mainSession =
          mainFrame instanceof CdpFrame ? mainFrame._client() : undefined;
        let origin = 'null';
        try {
          origin = new URL(frame.url()).origin;
        } catch {
          // Непрозрачный origin не расширяет границу перехода
        }
        this.#network.dispose();
        this.#network = new ClickNetwork({
          page,
          session,
          loaderId,
          frameId,
          origin,
          mainFrame: mainFrame === frame,
          current: () => {
            try {
              return (
                !page.isClosed() &&
                !frame.detached &&
                frame.page() === page &&
                frame._id === frameId &&
                frame._loaderId === loaderId &&
                frame._client() === session &&
                page.mainFrame() === mainFrame &&
                (!(mainFrame instanceof CdpFrame) ||
                  (mainFrame._id === mainFrameId &&
                    mainFrame._loaderId === mainLoader &&
                    mainFrame._client() === mainSession))
              );
            } catch {
              return false;
            }
          },
          singleFrame: () => page.frames().length === 1,
        });
      }
      if (!this.environment?.javascriptEvaluation || this.#closedDom) {
        return;
      }
      const world = frame.isolatedRealm();
      const context = world.context;
      if (!context) {
        return;
      }
      const session = frame._client();
      const loaderId = frame._loaderId;
      this.#source = {
        session,
        contextId: context.id,
        current: () =>
          !frame.detached &&
          frame._loaderId === loaderId &&
          frame._client() === session &&
          world.context === context,
      };
      session.on('Runtime.bindingCalled', this.#onBinding);
      session.on('Runtime.executionContextDestroyed', this.#onDestroyed);
      session.on('Runtime.executionContextsCleared', this.#onLost);
      session.on(CDPSessionEvent.Disconnected, this.#onLost);
      this.environment.page.on('dialog', this.#onLost);
      this.environment.page.on('close', this.#onLost);
      this.#expiry = setTimeout(this.#onLost, 60000);
      this.#expiry.unref();
      const input = AbortSignal.any([signal, this.#cancel.signal]);
      await raceWithTimeout(this.#install(handle), {
        timeoutMs: 200,
        signal: input,
        createError: () => new Error('Click observation unavailable'),
      });
    } catch {
      this.#incomplete = true;
      this.disposeDom();
    }
  }

  async #install(handle: ElementHandle<Element>): Promise<void> {
    const source = this.#source;
    const objectId = handle.remoteObject().objectId;
    if (!source || !objectId || !this.#current()) {
      return;
    }
    try {
      const described = await source.session.send(
        'DOM.describeNode',
        {objectId},
        {timeout: 200},
      );
      if (!this.#current()) {
        return;
      }
      const resolved = await source.session.send(
        'DOM.resolveNode',
        {
          backendNodeId: described.node.backendNodeId,
          executionContextId: source.contextId,
          objectGroup: this.#name,
        },
        {timeout: 200},
      );
      source.targetObjectId = resolved.object.objectId;
      if (!source.targetObjectId || !this.#current()) {
        return;
      }
      await source.session.send(
        'Runtime.addBinding',
        {name: this.#name, executionContextId: source.contextId},
        {timeout: 200},
      );
      if (!this.#current()) {
        return;
      }
      const installed = await source.session.send(
        'Runtime.callFunctionOn',
        {
          objectId: source.targetObjectId,
          functionDeclaration: `function(name, expiry) { return (${installClickObservation.toString()})(this, name, expiry); }`,
          arguments: [{value: this.#name}, {value: Date.now() + 60000}],
          objectGroup: this.#name,
        },
        {timeout: 200},
      );
      source.observerObjectId = installed.result.objectId;
      if (
        !installed.exceptionDetails &&
        source.observerObjectId &&
        this.#target?.kind &&
        this.#current()
      ) {
        this.#available = true;
      }
    } finally {
      if (!this.#current()) {
        this.#cleanup();
      }
    }
  }

  #current(): boolean {
    return !this.#closedDom && Boolean(this.#source?.current());
  }

  async arm(signal: AbortSignal): Promise<void> {
    const source = this.#source;
    if (!this.#available || !source?.observerObjectId || !this.#current()) {
      return;
    }
    try {
      this.#collecting = true;
      const result = await raceWithTimeout(
        source.session.send(
          'Runtime.callFunctionOn',
          {
            objectId: source.observerObjectId,
            functionDeclaration: 'function() { this.arm(); }',
          },
          {timeout: 200},
        ),
        {
          timeoutMs: 200,
          signal: AbortSignal.any([signal, this.#cancel.signal]),
          createError: () => new Error('Click observation unavailable'),
        },
      );
      if (result.exceptionDetails || !this.#current()) {
        this.#incomplete = true;
        this.#collecting = false;
      } else {
        this.#armed = true;
      }
    } catch {
      this.#incomplete = true;
      this.#collecting = false;
    }
  }

  dispatch(): void {
    if (!this.#report) {
      this.#dispatch = 'attempted';
      this.#stage = 'dispatch';
      this.#network.dispatch();
    }
  }

  returned(): void {
    if (!this.#report) {
      this.#dispatch = 'returned';
      this.#stage = 'wait';
    }
  }

  complete(): void {
    if (this.#dispatch === 'returned') {
      this.#stage = 'complete';
    }
  }

  readonly #onLost = (): void => {
    this.#incomplete = true;
    this.disposeDom();
  };

  readonly #onDestroyed = (
    event: Protocol.Runtime.ExecutionContextDestroyedEvent,
  ): void => {
    if (event.executionContextId === this.#source?.contextId) {
      this.#onLost();
    }
  };

  readonly #onBinding = (event: Protocol.Runtime.BindingCalledEvent): void => {
    if (
      this.#closedDom ||
      this.#report ||
      event.name !== this.#name ||
      event.executionContextId !== this.#source?.contextId
    ) {
      return;
    }
    if (this.#messages === 256) {
      this.#incomplete = true;
      this.#truncated = true;
      this.disposeDom();
      return;
    }
    this.#messages++;
    const message = readClickObservationMessage(event.payload);
    if (!message) {
      this.#incomplete = true;
      return;
    }
    switch (message.kind) {
      case 'state':
        this.#target = {...this.#target, ...message.target};
        this.#form = message.form;
        this.#incomplete ||= message.partial;
        break;
      case 'event':
        if (!this.#collecting || this.#dispatch === 'not-sent') {
          return;
        }
        if (
          this.#events.length === 32 ||
          this.#events.some(item => item.order >= message.event.order)
        ) {
          this.#incomplete = true;
          return;
        }
        if (message.event.order !== this.#events.length + 1) {
          this.#incomplete = true;
        }
        this.#events.push(message.event);
        if (this.#form?.associated) {
          if (
            message.event.type === 'invalid' &&
            message.event.target !== 'other' &&
            message.event.target !== 'unknown'
          ) {
            this.#form.invalid = true;
          }
          if (
            message.event.type === 'submit' &&
            message.event.target === 'form'
          ) {
            this.#submitOrder = message.event.order;
            this.#form.submitObserved = true;
            this.#form.submitter = message.event.submitter;
            this.#form.trusted = message.event.trusted;
            delete this.#form.defaultPrevented;
          }
        }
        break;
      case 'settled': {
        const index = this.#events.findIndex(
          item => item.order === message.order,
        );
        const item = this.#events[index];
        if (!item || item.phase === 'complete') {
          return;
        }
        if (
          (message.defaultPrevented === true && !item.cancelable) ||
          (message.defaultPrevented === false && item.defaultPrevented === true)
        ) {
          this.#incomplete = true;
          return;
        }
        if (message.phase === 'complete') {
          this.#events[index] = {
            ...item,
            phase: 'complete',
            defaultPrevented: message.defaultPrevented,
          };
        } else {
          this.#events[index] = {
            ...item,
            phase: 'bubble',
            bubbleObserved: true,
          };
          if (message.defaultPrevented === true) {
            this.#events[index].defaultPrevented = true;
          }
        }
        if (
          message.defaultPrevented !== undefined &&
          this.#form?.associated &&
          item.order === this.#submitOrder
        ) {
          this.#form.defaultPrevented = message.defaultPrevented;
        }
        break;
      }
      case 'overflow':
        this.#incomplete = true;
        this.#truncated = true;
        break;
      case 'after':
        this.#target = {...this.#target, after: message.target};
        break;
      case 'lost':
        this.#onLost();
        break;
    }
  };

  async stop(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      this.#network.dispose();
    }
    if (this.#closedDom) {
      return;
    }
    const source = this.#source;
    try {
      if (source?.observerObjectId && this.#current() && !signal?.aborted) {
        const result = await raceWithTimeout(
          source.session.send(
            'Runtime.callFunctionOn',
            {
              objectId: source.observerObjectId,
              functionDeclaration: 'function() { this.stop(); }',
            },
            {timeout: 200},
          ),
          {
            timeoutMs: 200,
            signal: AbortSignal.any(
              signal ? [signal, this.#cancel.signal] : [this.#cancel.signal],
            ),
            createError: () => new Error('Click observation unavailable'),
          },
        );
        if (result.exceptionDetails) {
          this.#incomplete = true;
        }
      } else if (source) {
        this.#incomplete = true;
      }
    } catch {
      this.#incomplete = true;
    } finally {
      if (signal?.aborted) {
        this.#network.dispose();
      }
      this.#collecting = false;
      this.#closedDom = true;
      this.#detach();
      this.#cleanup();
    }
  }

  #delivery(): ClickDelivery {
    const button = this.options.button === 'right' ? 2 : 0;
    let type: ClickDomEvent['type'] = 'click';
    if (button === 2) {
      type = this.#events.some(
        event =>
          event.type === 'contextmenu' &&
          event.trusted &&
          event.button === button,
      )
        ? 'contextmenu'
        : 'auxclick';
    }
    let matches = 0;
    let firstClick = false;
    let secondClick = false;
    let other = false;
    let partial = false;
    for (const event of this.#events) {
      if (!event.trusted) {
        continue;
      }
      const related =
        event.target === 'target' ||
        event.target === 'descendant' ||
        event.target === 'label' ||
        event.target === 'control';
      if (event.type === type && event.button === button) {
        if (related) {
          matches++;
          firstClick ||= event.count === 1;
          secondClick ||= event.count === 2;
        } else if (event.target === 'other' || event.target === 'form') {
          other = true;
        }
      }
      if (related && (event.type === 'focus' || event.button === button)) {
        partial = true;
      }
    }
    if (
      matches >= this.options.count &&
      (this.options.count === 1 || button === 2 || (firstClick && secondClick))
    ) {
      return 'observed';
    }
    if (matches > 0) {
      return 'partial';
    }
    if (other) {
      return 'other-target';
    }
    if (partial) {
      return 'partial';
    }
    return this.#available && !this.#incomplete ? 'not-observed' : 'unknown';
  }

  finish(): ClickDiagnostic {
    if (this.#report) {
      return this.#report;
    }
    if (
      !this.#available ||
      !this.#armed ||
      this.#events.some(event => event.phase !== 'complete')
    ) {
      this.#incomplete = true;
    }
    const target = this.#target;
    if (target?.after) {
      Object.freeze(target.after);
    }
    const facts: ClickFacts = {
      button: this.options.button ?? 'left',
      count: this.options.count,
      elapsedMs: Math.min(
        86400000,
        Math.max(0, Math.floor(performance.now() - this.#startedAt)),
      ),
      ...(target ? {target: Object.freeze({...target})} : {}),
      ...(this.#form ? {form: Object.freeze({...this.#form})} : {}),
      ...(this.#incomplete ? {incomplete: true} : {}),
      ...(this.#truncated ? {truncated: true} : {}),
    };
    if (this.#dispatch === 'not-sent') {
      const stage = this.#stage === 'resolve' ? 'resolve' : 'preparation';
      this.#report = Object.freeze({
        ...facts,
        stage,
        dispatch: 'not-sent',
        delivery: 'unknown',
      });
    } else {
      let progress: ClickDispatchProgress;
      if (this.#dispatch === 'attempted') {
        progress = {stage: 'dispatch', dispatch: 'attempted'};
      } else {
        progress = {
          stage: this.#stage === 'complete' ? 'complete' : 'wait',
          dispatch: 'returned',
        };
      }
      const network = this.#network.finish(
        Boolean(this.options.ownershipRevision),
      );
      this.#report = Object.freeze({
        ...facts,
        ...progress,
        ...network,
        ...(network.network.observation !== 'available' ||
        network.effects.observation !== 'available'
          ? {incomplete: true}
          : {}),
        ...(network.network.truncated || network.effects.truncated
          ? {truncated: true}
          : {}),
        delivery: this.#delivery(),
        ...(this.#available
          ? {
              events: Object.freeze(
                this.#events.map(event => Object.freeze({...event})),
              ),
            }
          : {}),
      });
    }
    if (this.#dispatch === 'not-sent') {
      this.#network.dispose();
    }
    this.disposeDom();
    return this.#report;
  }

  readLate(revision: string): ClickDiagnostic | undefined {
    if (!this.#report) {
      return undefined;
    }
    if (
      this.#report.dispatch === 'not-sent' ||
      !this.options.ownershipRevision ||
      this.options.ownershipRevision !== revision
    ) {
      this.dispose();
      return undefined;
    }
    const late = this.#network.readLate();
    return late ? Object.freeze({...this.#report, late}) : undefined;
  }

  #detach(): void {
    clearTimeout(this.#expiry);
    const session = this.#source?.session;
    session?.off('Runtime.bindingCalled', this.#onBinding);
    session?.off('Runtime.executionContextDestroyed', this.#onDestroyed);
    session?.off('Runtime.executionContextsCleared', this.#onLost);
    session?.off(CDPSessionEvent.Disconnected, this.#onLost);
    this.environment?.page.off('dialog', this.#onLost);
    this.environment?.page.off('close', this.#onLost);
  }

  #cleanup(): void {
    const source = this.#source;
    if (!source) {
      return;
    }
    const objectId = source.observerObjectId ?? source.targetObjectId;
    if (objectId) {
      // removeBinding не удаляет функцию, оставшуюся в исходном контексте
      const functionDeclaration = source.observerObjectId
        ? 'function(name) { try { this.stop(); } finally { delete globalThis[name]; } }'
        : 'function(name) { delete globalThis[name]; }';
      void source.session
        .send(
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration,
            arguments: [{value: this.#name}],
          },
          {timeout: 200},
        )
        .catch(() => {});
    }
    void source.session
      .send('Runtime.removeBinding', {name: this.#name}, {timeout: 200})
      .catch(() => {});
    void source.session
      .send(
        'Runtime.releaseObjectGroup',
        {objectGroup: this.#name},
        {timeout: 200},
      )
      .catch(() => {});
  }

  dispose(): void {
    this.completeDelivery();
    this.#disposed = true;
    this.#network.dispose();
    this.disposeDom();
  }

  disposeDom(): void {
    if (this.#closedDom) {
      return;
    }
    this.#incomplete = true;
    this.#collecting = false;
    this.#closedDom = true;
    this.#cancel.abort();
    this.#detach();
    this.#cleanup();
  }
}
