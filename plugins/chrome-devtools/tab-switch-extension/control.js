// Закрытый документ расширения: только фиксированные операции над своей парой.
'use strict';
(() => {
  const protocol = 3;
  const operations = new Map();
  const failureReasons = new WeakMap();
  function refuse(message, reason) {
    const error = new Error(message);
    failureReasons.set(error, reason);
    throw error;
  }
  const side = (pair, id) => {
    if (id === pair.first.tabId) {return 'first';}
    if (id === pair.second.tabId) {return 'second';}
    return 'other';
  };
  function nativeEvent(evidence, type, member, afterDispatch, scope = 'pair') {
    if (evidence.events.length < 16) {
      evidence.events.push({scope, type, side: member, order: evidence.events.length + 1, afterDispatch});
    } else {evidence.eventsTruncated = true;}
  }
  let watched;
  const nonce = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
  const markerUrl = marker => {
    if (!nonce.test(marker)) {refuse('INVALID_MARKER', 'marker-changed');}
    return `${chrome.runtime.getURL('marker.html')}#${marker}`;
  };
  const positiveId = id => Number.isSafeInteger(id) && id > 0;
  function check(request, operation) {
    if (location.href !== chrome.runtime.getURL('control.html') ||
        chrome.runtime.getManifest().version !== '1.2') {
      refuse('INCOMPATIBLE_CONTROL', 'bridge-incompatible');
    }
    if (operation.cancelled) {refuse('CANCELLED', 'cancelled');}
    if (!Number.isFinite(request.deadline) || Date.now() >= request.deadline ||
        request.deadline > Date.now() + 5000) {refuse('DEADLINE', 'deadline');}
  }
  function checkPair(pair) {
    if (!pair || !positiveId(pair.windowId) || !positiveId(pair.first?.tabId) ||
        !positiveId(pair.second?.tabId) || pair.first.tabId === pair.second.tabId) {
      refuse('INVALID_PAIR', 'membership-changed');
    }
  }
  function checkWindowState(window, windowId) {
    if (window.id !== windowId || window.type !== 'normal') {
      refuse('WINDOW_CHANGED', 'window-changed');
    }
    if (window.focused) {refuse('WINDOW_FOCUSED', 'window-focused');}
    if (window.state === 'minimized') {refuse('WINDOW_MINIMIZED', 'window-minimized');}
  }
  function checkWindow(window, pair, activeTabId, operation) {
    const tabs = window.tabs;
    const active = Array.isArray(tabs) ? tabs.filter(tab => tab.active) : [];
    operation.evidence.snapshot = {
      active: active.length === 1 && positiveId(active[0].id) ? side(pair, active[0].id) : 'unknown',
      ...(Array.isArray(tabs) ? {tabCount: Math.min(255, tabs.length),
        firstPresent: tabs.some(tab => tab.id === pair.first.tabId),
        secondPresent: tabs.some(tab => tab.id === pair.second.tabId)} : {}),
      ...(typeof window.focused === 'boolean' ? {focused: window.focused} : {}),
      ...(['normal', 'minimized', 'maximized', 'fullscreen', 'locked-fullscreen'].includes(window.state) ? {minimized: window.state === 'minimized'} : {}),
    };
    if (Array.isArray(tabs) && tabs.length > 255) {operation.evidence.eventsTruncated = true;}
    checkWindowState(window, pair.windowId);
    if (!Array.isArray(tabs) || tabs.length !== 2 ||
        !tabs.some(tab => tab.id === pair.first.tabId) ||
        !tabs.some(tab => tab.id === pair.second.tabId) ||
        tabs.some(tab => tab.windowId !== pair.windowId)) {
      refuse('PAIR_CHANGED', 'membership-changed');
    }
    if (active.length !== 1 || !tabs.some(tab => tab.id === activeTabId && tab.active)) {
      refuse('PAIR_CHANGED', 'active-mismatch');
    }
  }
  function observe(pair, expected, continuous = false) {
    let invalid = false;
    let sent = false;
    let activations = 0;
    let reason;
    const evidence = {events: [], eventsTruncated: false};
    const changed = code => {invalid = true; reason ??= code;};
    const record = (type, id) => nativeEvent(evidence, type, id === undefined ? 'unknown' : side(pair, id), sent);
    const activation = Promise.withResolvers();
    const listeners = [];
    function on(event, listener) {
      event.addListener(listener);
      listeners.push([event, listener]);
    }
    const member = id => id === pair.first.tabId || id === pair.second.tabId;
    on(chrome.tabs.onActivated, info => {
      if (info.windowId !== pair.windowId) {return;}
      record('activated', info.tabId);
      if (!sent || info.tabId !== expected || ++activations !== 1) {changed('external-activation');}
      activation.resolve();
    });
    on(chrome.tabs.onCreated, tab => {if (tab.windowId === pair.windowId) {record('created', tab.id); changed('external-created');}});
    on(chrome.tabs.onRemoved, (id, info) => {if (member(id) || info.windowId === pair.windowId) {record('removed', id); changed('external-removed');}});
    on(chrome.tabs.onAttached, (id, info) => {if (member(id) || info.newWindowId === pair.windowId) {record('attached', id); changed('external-attached');}});
    on(chrome.tabs.onDetached, (id, info) => {if (member(id) || info.oldWindowId === pair.windowId) {record('detached', id); changed('external-detached');}});
    on(chrome.tabs.onMoved, (id, info) => {if (member(id) || info.windowId === pair.windowId) {record('moved', id); changed('external-moved');}});
    on(chrome.tabs.onReplaced, (added, removed) => {if (member(added) || member(removed)) {record('replaced', member(removed) ? removed : added); changed('external-replaced');}});
    on(chrome.tabs.onUpdated, (id, change) => {
      if (!member(id)) {return;}
      if (change.status === 'loading') {
        record('loading', id);
        if (!continuous) {changed('external-loading');}
      }
      if (change.discarded === true) {record('discarded', id); changed('external-discarded');}
    });
    on(chrome.windows.onFocusChanged, id => {if (id === pair.windowId) {record('focus'); changed('external-focus');}});
    on(chrome.windows.onRemoved, id => {if (id === pair.windowId) {record('window-removed'); changed('external-window-removed');}});
    on(chrome.windows.onBoundsChanged, window => {
      if (window.id === pair.windowId && window.state === 'minimized') {record('minimized'); changed('external-minimized');}
    });
    return {
      evidence,
      reason() {return reason;},
      check() {if (invalid) {refuse('EXTERNAL_CHANGE', reason);}},
      sending(tabId = expected) {expected = tabId; sent = true; activations = 0;},
      idle() {sent = false;},
      activation: activation.promise,
      confirm() {
        this.check();
        if (activations !== 1) {refuse('ACTIVATION_UNCONFIRMED', 'activation-unconfirmed');}
      },
      close() {for (const [event, listener] of listeners) {event.removeListener(listener);}},
    };
  }
  function watch(pair) {
    if (!watched) {watched = {pair, observation: observe(pair, undefined, true)};}
    if (watched.pair.windowId !== pair.windowId ||
        watched.pair.first.tabId !== pair.first.tabId ||
        watched.pair.second.tabId !== pair.second.tabId) {refuse('PAIR_CHANGED', 'membership-changed');}
    watched.observation.check();
    return watched.observation;
  }
  async function awaitMarkers(request, operation, created, urls) {
    const tabs = created?.tabs;
    if (!positiveId(created?.id) || !Array.isArray(tabs) || tabs.length !== 2 ||
        tabs.some(tab => !positiveId(tab.id) || tab.windowId !== created.id)) {
      refuse('INVALID_PAIR', 'membership-changed');
    }
    const ids = new Set(tabs.map(tab => tab.id));
    const active = tabs.filter(tab => tab.active);
    if (ids.size !== 2 || active.length !== 1) {refuse('INVALID_PAIR', 'membership-changed');}
    const initialActiveId = active[0].id;
    const pendingSide = id => {
      const tab = tabs.find(tab => tab.id === id);
      if (!tab) {return 'other';}
      if (tab.url === urls[0]) {return 'first';}
      if (tab.url === urls[1]) {return 'second';}
      return 'unknown';
    };
    const record = (type, id) => nativeEvent(operation.evidence, type, id === undefined ? 'unknown' : pendingSide(id), true, 'markers');
    const completed = Promise.withResolvers();
    const listeners = [];
    let settled = false;
    let reading = false;
    let changed = false;
    const fail = error => {
      if (!settled) {settled = true; completed.reject(error);}
    };
    function on(event, listener) {
      event.addListener(listener);
      listeners.push([event, listener]);
    }
    async function inspect() {
      if (settled) {return;}
      if (reading) {changed = true; return;}
      reading = true;
      try {
        do {
          changed = false;
          check(request, operation);
          const window = await chrome.windows.get(created.id, {populate: true});
          if (settled) {return;}
          check(request, operation);
          checkWindowState(window, created.id);
          if (!Array.isArray(window.tabs) || window.tabs.length !== 2 ||
              window.tabs.some(tab => !ids.has(tab.id) || tab.windowId !== created.id) ||
              window.tabs.filter(tab => tab.active).length !== 1 ||
              !window.tabs.some(tab => tab.id === initialActiveId && tab.active)) {
            refuse('PAIR_CHANGED', 'membership-changed');
          }
          const first = window.tabs.find(tab => tab.url === urls[0]);
          const second = window.tabs.find(tab => tab.url === urls[1]);
          if (first && second) {
            const pair = {windowId: created.id,
              first: {tabId: first.id}, second: {tabId: second.id}};
            checkWindow(window, pair, pair.first.tabId, operation);
            watch(pair);
            settled = true;
            completed.resolve(pair);
            return;
          }
          if (window.tabs.some(tab => tab.url && tab.url !== 'about:blank' && !urls.includes(tab.url)) ||
              window.tabs.every(tab => urls.includes(tab.url))) {
            refuse('MARKER_CHANGED', 'marker-changed');
          }
        } while (changed && !settled);
      } catch (error) {fail(error);}
      finally {reading = false;}
    }
    on(chrome.tabs.onUpdated, (id, change) => {
      if (!ids.has(id)) {return;}
      if (change.status === 'loading') {record('loading', id);}
      if (change.discarded === true) {record('discarded', id);}
      if ((change.url && change.url !== 'about:blank' && !urls.includes(change.url)) ||
          change.discarded === true) {
        operation.evidence.reason ??= change.discarded === true ? 'external-discarded' : 'marker-changed';
        fail(new Error('MARKER_CHANGED'));
      } else {void inspect();}
    });
    on(chrome.tabs.onReplaced, (added, removed) => {
      if (ids.has(added) || ids.has(removed)) {record('replaced', removed); operation.evidence.reason ??= 'external-replaced'; fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onRemoved, (id, info) => {
      if (ids.has(id) || info.windowId === created.id) {record('removed', id); operation.evidence.reason ??= 'external-removed'; fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onAttached, (id, info) => {
      if (ids.has(id) || info.newWindowId === created.id) {record('attached', id); operation.evidence.reason ??= 'external-attached'; fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onDetached, (id, info) => {
      if (ids.has(id) || info.oldWindowId === created.id) {record('detached', id); operation.evidence.reason ??= 'external-detached'; fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onCreated, tab => {
      if (tab.windowId === created.id && !ids.has(tab.id)) {record('created', tab.id); operation.evidence.reason ??= 'external-created'; fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onActivated, info => {
      if (info.windowId === created.id) {record('activated', info.tabId);}
      if (info.windowId === created.id && info.tabId !== initialActiveId) {operation.evidence.reason ??= 'external-activation'; fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.windows.onRemoved, id => {
      if (id === created.id) {record('window-removed'); operation.evidence.reason ??= 'external-window-removed'; fail(new Error('WINDOW_CHANGED'));}
    });
    on(chrome.windows.onFocusChanged, id => {
      if (id === created.id) {record('focus'); operation.evidence.reason ??= 'external-focus'; fail(new Error('WINDOW_FOCUSED'));}
    });
    on(chrome.windows.onBoundsChanged, window => {
      if (window.id === created.id && window.state === 'minimized') {record('minimized'); operation.evidence.reason ??= 'external-minimized'; fail(new Error('WINDOW_MINIMIZED'));}
    });
    const timer = setTimeout(() => {operation.evidence.reason ??= 'deadline'; fail(new Error('DEADLINE'));},
      Math.max(0, request.deadline - Date.now()));
    operation.cancelWait = () => {operation.evidence.reason ??= 'cancelled'; fail(new Error('CANCELLED'));};
    try {
      void inspect();
      return await completed.promise;
    } finally {
      clearTimeout(timer);
      operation.cancelWait = undefined;
      for (const [event, listener] of listeners) {event.removeListener(listener);}
    }
  }

  async function run(request, method, action) {
    if (!request || !nonce.test(request.operationId) || operations.size) {
      return {ok: false, reason: 'INVALID_OPERATION', effectPossible: false};
    }
    const operation = {cancelled: false, effectPossible: false,
      evidence: {method, chromeCall: false, effect: false, events: [], eventsTruncated: false}};
    const evidence = () => {
      const observed = watched?.observation.evidence;
      if (observed) {
        const available = 16 - operation.evidence.events.length;
        return {...operation.evidence,
          events: [...operation.evidence.events, ...observed.events.slice(0, available)],
          eventsTruncated: operation.evidence.eventsTruncated || observed.eventsTruncated || observed.events.length > available};
      }
      return operation.evidence;
    };
    operations.set(request.operationId, operation);
    try {
      check(request, operation);
      const value = await action(operation);
      return {ok: true, value, evidence: evidence()};
    } catch (error) {
      const reasons = new Set(['INVALID_MARKER', 'INCOMPATIBLE_CONTROL', 'CANCELLED',
        'DEADLINE', 'INVALID_PAIR', 'WINDOW_CHANGED', 'WINDOW_FOCUSED',
        'WINDOW_MINIMIZED', 'PAIR_CHANGED', 'EXTERNAL_CHANGE',
        'ACTIVATION_UNCONFIRMED', 'MARKER_CHANGED']);
      operation.evidence.reason ??= watched?.observation.reason() ?? failureReasons.get(error) ?? 'api-failed';
      return {ok: false, reason: reasons.has(error.message) ? error.message : 'API_FAILED', evidence: evidence(),
        cause: {name: error.name, message: error.message},
        effectPossible: operation.effectPossible,
        ...(operation.partial ? {partial: operation.partial} : {})};
    } finally {
      operations.delete(request.operationId);
    }
  }
  async function discard(request, operation) {
    if (!positiveId(request.windowId) || !Array.isArray(request.tabs) ||
        request.tabs.length > 2) {refuse('INVALID_PAIR', 'membership-changed');}
    const entries = request.tabs.map(tab => ({...tab, url: markerUrl(tab.marker)}));
    for (const entry of entries) {
      const current = await chrome.tabs.get(entry.tabId);
      if (!positiveId(entry.tabId) || current.windowId !== request.windowId ||
          current.url !== entry.url) {refuse('MARKER_CHANGED', 'marker-changed');}
    }
    for (const entry of entries) {
      const current = await chrome.tabs.get(entry.tabId);
      if (current.windowId !== request.windowId || current.url !== entry.url) {
        refuse('MARKER_CHANGED', 'marker-changed');
      }
      check(request, operation);
      operation.effectPossible = true;
      operation.evidence.chromeCall = true;
      operation.evidence.effect = 'unknown';
      await chrome.tabs.remove(entry.tabId);
      operation.evidence.effect = true;
    }
  }
  const api = {
    async hello() {
      return {id: chrome.runtime.id, href: location.href,
        version: chrome.runtime.getManifest().version, protocol,
        api: typeof chrome.windows?.create === 'function' &&
          typeof chrome.tabs?.update === 'function',
        hasTab: (await chrome.tabs.getCurrent()) !== undefined};
    },
    create(request) {
      return run(request, 'create', async operation => {
        if (!Array.isArray(request.markers) || request.markers.length !== 2 ||
            request.markers[0] === request.markers[1]) {refuse('INVALID_MARKER', 'marker-changed');}
        const urls = request.markers.map(markerUrl);
        const focusEvents = [];
        const onFocus = id => focusEvents.push(id);
        chrome.windows.onFocusChanged.addListener(onFocus);
        try {
          check(request, operation);
          operation.effectPossible = true;
          operation.evidence.chromeCall = true;
          operation.evidence.effect = 'unknown';
          const created = await chrome.windows.create({focused: false, type: 'normal', url: urls});
          if (positiveId(created?.id)) {operation.evidence.effect = true;}
          operation.partial = {windowId: created?.id,
            tabIds: (created?.tabs ?? []).map(tab => tab.id).filter(positiveId)};
          const pair = await awaitMarkers(request, operation, created, urls);
          check(request, operation);
          if (focusEvents.includes(pair.windowId)) {refuse('WINDOW_FOCUSED', 'window-focused');}
          watch(pair);
          return pair;
        } finally {
          chrome.windows.onFocusChanged.removeListener(onFocus);
        }
      });
    },
    activate(request) {
      return run(request, 'activate', async operation => {
        checkPair(request.pair);
        const pair = request.pair;
        if (request.fromTabId === request.toTabId ||
            ![pair.first.tabId, pair.second.tabId].includes(request.fromTabId) ||
            ![pair.first.tabId, pair.second.tabId].includes(request.toTabId)) {
          refuse('INVALID_PAIR', 'membership-changed');
        }
        const continuous = watch(pair);
        const observation = observe(pair, request.toTabId);
        let timer;
        try {
          const window = await chrome.windows.get(pair.windowId, {populate: true});
          checkWindow(window, pair, request.fromTabId, operation);
          observation.check();
          check(request, operation);
          continuous.check();
          continuous.sending(request.toTabId);
          observation.sending();
          operation.effectPossible = true;
          operation.evidence.chromeCall = true;
          operation.evidence.effect = 'unknown';
          await chrome.tabs.update(request.toTabId, {active: true});
          const timeout = Promise.withResolvers();
          timer = setTimeout(() => {operation.evidence.reason ??= 'deadline'; timeout.reject(new Error('DEADLINE'));},
            Math.max(0, request.deadline - Date.now()));
          await Promise.race([observation.activation, timeout.promise]);
          const after = await chrome.windows.get(pair.windowId, {populate: true});
          checkWindow(after, pair, request.toTabId, operation);
          operation.evidence.effect = true;
          check(request, operation);
          observation.confirm();
          continuous.confirm();
          continuous.idle();
        } finally {
          clearTimeout(timer);
          observation.close();
        }
      });
    },
    verify(request) {
      return run(request, 'verify', async operation => {
        checkPair(request.pair);
        const continuous = watch(request.pair);
        const observation = observe(request.pair);
        try {
          const window = await chrome.windows.get(request.pair.windowId, {populate: true});
          checkWindow(window, request.pair, request.activeTabId, operation);
          observation.check();
          continuous.check();
          check(request, operation);
        } finally {observation.close();}
      });
    },
    finish(request) {
      return run(request, 'finish', async operation => {
        if (watched) {
          operation.evidence.events = [...watched.observation.evidence.events];
          operation.evidence.eventsTruncated = watched.observation.evidence.eventsTruncated;
          operation.evidence.reason = watched.observation.reason();
        }
        try {watched?.observation.check();}
        finally {watched?.observation.close(); watched = undefined;}
      });
    },
    dispose() {
      const evidence = {method: 'finish', chromeCall: false, effect: false,
        events: watched?.observation.evidence.events ?? [],
        eventsTruncated: watched?.observation.evidence.eventsTruncated ?? false,
        ...(watched?.observation.reason() ? {reason: watched.observation.reason()} : {})};
      watched?.observation.close(); watched = undefined;
      return evidence;
    },
    discard(request) {return run(request, 'discard', operation => discard(request, operation));},
    cancel(operationId) {
      const operation = operations.get(operationId);
      if (operation) {
        operation.cancelled = true;
        operation.cancelWait?.();
      }
    },
  };
  Object.defineProperty(globalThis, 'tabSwitchControl', {value: Object.freeze(api)});
})();
