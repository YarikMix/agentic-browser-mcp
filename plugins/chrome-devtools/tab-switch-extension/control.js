// Закрытый документ расширения: только фиксированные операции над своей парой.
'use strict';
(() => {
  const protocol = 2;
  const operations = new Map();
  let watched;
  const nonce = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
  const markerUrl = marker => {
    if (!nonce.test(marker)) {throw new Error('INVALID_MARKER');}
    return `${chrome.runtime.getURL('marker.html')}#${marker}`;
  };
  const positiveId = id => Number.isSafeInteger(id) && id > 0;
  function check(request, operation) {
    if (location.href !== chrome.runtime.getURL('control.html') ||
        chrome.runtime.getManifest().version !== '1.1') {
      throw new Error('INCOMPATIBLE_CONTROL');
    }
    if (operation.cancelled) {throw new Error('CANCELLED');}
    if (!Number.isFinite(request.deadline) || Date.now() >= request.deadline ||
        request.deadline > Date.now() + 5000) {throw new Error('DEADLINE');}
  }
  function checkPair(pair) {
    if (!pair || !positiveId(pair.windowId) || !positiveId(pair.first?.tabId) ||
        !positiveId(pair.second?.tabId) || pair.first.tabId === pair.second.tabId) {
      throw new Error('INVALID_PAIR');
    }
  }
  function checkWindowState(window, windowId) {
    if (window.id !== windowId || window.type !== 'normal') {
      throw new Error('WINDOW_CHANGED');
    }
    if (window.focused) {throw new Error('WINDOW_FOCUSED');}
    if (window.state === 'minimized') {throw new Error('WINDOW_MINIMIZED');}
  }
  function checkWindow(window, pair, activeTabId) {
    checkWindowState(window, pair.windowId);
    const tabs = window.tabs;
    if (!Array.isArray(tabs) || tabs.length !== 2 ||
        !tabs.some(tab => tab.id === pair.first.tabId) ||
        !tabs.some(tab => tab.id === pair.second.tabId) ||
        tabs.some(tab => tab.windowId !== pair.windowId) ||
        tabs.filter(tab => tab.active).length !== 1 ||
        !tabs.some(tab => tab.id === activeTabId && tab.active)) {
      throw new Error('PAIR_CHANGED');
    }
  }
  function observe(pair, expected, continuous = false) {
    let invalid = false;
    let sent = false;
    let activations = 0;
    const activation = Promise.withResolvers();
    const listeners = [];
    function on(event, listener) {
      event.addListener(listener);
      listeners.push([event, listener]);
    }
    const member = id => id === pair.first.tabId || id === pair.second.tabId;
    on(chrome.tabs.onActivated, info => {
      if (info.windowId !== pair.windowId) {return;}
      if (!sent || info.tabId !== expected || ++activations !== 1) {invalid = true;}
      activation.resolve();
    });
    on(chrome.tabs.onCreated, tab => {if (tab.windowId === pair.windowId) {invalid = true;}});
    on(chrome.tabs.onRemoved, (id, info) => {if (member(id) || info.windowId === pair.windowId) {invalid = true;}});
    on(chrome.tabs.onAttached, (id, info) => {if (member(id) || info.newWindowId === pair.windowId) {invalid = true;}});
    on(chrome.tabs.onDetached, (id, info) => {if (member(id) || info.oldWindowId === pair.windowId) {invalid = true;}});
    on(chrome.tabs.onMoved, (id, info) => {if (member(id) || info.windowId === pair.windowId) {invalid = true;}});
    on(chrome.tabs.onReplaced, (added, removed) => {if (member(added) || member(removed)) {invalid = true;}});
    on(chrome.tabs.onUpdated, (id, change) => {
      if (member(id) && ((!continuous && change.status === 'loading') || change.discarded === true)) {invalid = true;}
    });
    on(chrome.windows.onFocusChanged, id => {if (id === pair.windowId) {invalid = true;}});
    on(chrome.windows.onRemoved, id => {if (id === pair.windowId) {invalid = true;}});
    on(chrome.windows.onBoundsChanged, window => {
      if (window.id === pair.windowId && window.state === 'minimized') {invalid = true;}
    });
    return {
      check() {if (invalid) {throw new Error('EXTERNAL_CHANGE');}},
      sending(tabId = expected) {expected = tabId; sent = true; activations = 0;},
      idle() {sent = false;},
      activation: activation.promise,
      confirm() {
        this.check();
        if (activations !== 1) {throw new Error('ACTIVATION_UNCONFIRMED');}
      },
      close() {for (const [event, listener] of listeners) {event.removeListener(listener);}},
    };
  }
  function watch(pair) {
    if (!watched) {watched = {pair, observation: observe(pair, undefined, true)};}
    if (watched.pair.windowId !== pair.windowId ||
        watched.pair.first.tabId !== pair.first.tabId ||
        watched.pair.second.tabId !== pair.second.tabId) {throw new Error('PAIR_CHANGED');}
    watched.observation.check();
    return watched.observation;
  }
  async function awaitMarkers(request, operation, created, urls) {
    const tabs = created?.tabs;
    if (!positiveId(created?.id) || !Array.isArray(tabs) || tabs.length !== 2 ||
        tabs.some(tab => !positiveId(tab.id) || tab.windowId !== created.id)) {
      throw new Error('INVALID_PAIR');
    }
    const ids = new Set(tabs.map(tab => tab.id));
    const active = tabs.filter(tab => tab.active);
    if (ids.size !== 2 || active.length !== 1) {throw new Error('INVALID_PAIR');}
    const initialActiveId = active[0].id;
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
            throw new Error('PAIR_CHANGED');
          }
          const first = window.tabs.find(tab => tab.url === urls[0]);
          const second = window.tabs.find(tab => tab.url === urls[1]);
          if (first && second) {
            const pair = {windowId: created.id,
              first: {tabId: first.id}, second: {tabId: second.id}};
            checkWindow(window, pair, pair.first.tabId);
            watch(pair);
            settled = true;
            completed.resolve(pair);
            return;
          }
          if (window.tabs.some(tab => tab.url && tab.url !== 'about:blank' && !urls.includes(tab.url)) ||
              window.tabs.every(tab => urls.includes(tab.url))) {
            throw new Error('MARKER_CHANGED');
          }
        } while (changed && !settled);
      } catch (error) {fail(error);}
      finally {reading = false;}
    }
    on(chrome.tabs.onUpdated, (id, change) => {
      if (!ids.has(id)) {return;}
      if ((change.url && change.url !== 'about:blank' && !urls.includes(change.url)) ||
          change.discarded === true) {
        fail(new Error('MARKER_CHANGED'));
      } else {void inspect();}
    });
    on(chrome.tabs.onReplaced, (added, removed) => {
      if (ids.has(added) || ids.has(removed)) {fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onRemoved, (id, info) => {
      if (ids.has(id) || info.windowId === created.id) {fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onAttached, (id, info) => {
      if (ids.has(id) || info.newWindowId === created.id) {fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onDetached, (id, info) => {
      if (ids.has(id) || info.oldWindowId === created.id) {fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onCreated, tab => {
      if (tab.windowId === created.id && !ids.has(tab.id)) {fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.tabs.onActivated, info => {
      if (info.windowId === created.id && info.tabId !== initialActiveId) {fail(new Error('EXTERNAL_CHANGE'));}
    });
    on(chrome.windows.onRemoved, id => {
      if (id === created.id) {fail(new Error('WINDOW_CHANGED'));}
    });
    on(chrome.windows.onFocusChanged, id => {
      if (id === created.id) {fail(new Error('WINDOW_FOCUSED'));}
    });
    on(chrome.windows.onBoundsChanged, window => {
      if (window.id === created.id && window.state === 'minimized') {fail(new Error('WINDOW_MINIMIZED'));}
    });
    const timer = setTimeout(() => fail(new Error('DEADLINE')),
      Math.max(0, request.deadline - Date.now()));
    operation.cancelWait = () => fail(new Error('CANCELLED'));
    try {
      void inspect();
      return await completed.promise;
    } finally {
      clearTimeout(timer);
      operation.cancelWait = undefined;
      for (const [event, listener] of listeners) {event.removeListener(listener);}
    }
  }

  async function run(request, action) {
    if (!request || !nonce.test(request.operationId) || operations.size) {
      return {ok: false, reason: 'INVALID_OPERATION', effectPossible: false};
    }
    const operation = {cancelled: false, effectPossible: false};
    operations.set(request.operationId, operation);
    try {
      check(request, operation);
      return {ok: true, value: await action(operation)};
    } catch (error) {
      const reasons = new Set(['INVALID_MARKER', 'INCOMPATIBLE_CONTROL', 'CANCELLED',
        'DEADLINE', 'INVALID_PAIR', 'WINDOW_CHANGED', 'WINDOW_FOCUSED',
        'WINDOW_MINIMIZED', 'PAIR_CHANGED', 'EXTERNAL_CHANGE',
        'ACTIVATION_UNCONFIRMED', 'MARKER_CHANGED']);
      return {ok: false, reason: reasons.has(error.message) ? error.message : 'API_FAILED',
        cause: {name: error.name, message: error.message},
        effectPossible: operation.effectPossible,
        ...(operation.partial ? {partial: operation.partial} : {})};
    } finally {
      operations.delete(request.operationId);
    }
  }
  async function discard(request, operation) {
    if (!positiveId(request.windowId) || !Array.isArray(request.tabs) ||
        request.tabs.length > 2) {throw new Error('INVALID_PAIR');}
    const entries = request.tabs.map(tab => ({...tab, url: markerUrl(tab.marker)}));
    for (const entry of entries) {
      const current = await chrome.tabs.get(entry.tabId);
      if (!positiveId(entry.tabId) || current.windowId !== request.windowId ||
          current.url !== entry.url) {throw new Error('MARKER_CHANGED');}
    }
    for (const entry of entries) {
      const current = await chrome.tabs.get(entry.tabId);
      if (current.windowId !== request.windowId || current.url !== entry.url) {
        throw new Error('MARKER_CHANGED');
      }
      check(request, operation);
      operation.effectPossible = true;
      await chrome.tabs.remove(entry.tabId);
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
      return run(request, async operation => {
        if (!Array.isArray(request.markers) || request.markers.length !== 2 ||
            request.markers[0] === request.markers[1]) {throw new Error('INVALID_MARKER');}
        const urls = request.markers.map(markerUrl);
        const focusEvents = [];
        const onFocus = id => focusEvents.push(id);
        chrome.windows.onFocusChanged.addListener(onFocus);
        try {
          check(request, operation);
          operation.effectPossible = true;
          const created = await chrome.windows.create({focused: false, type: 'normal', url: urls});
          operation.partial = {windowId: created?.id,
            tabIds: (created?.tabs ?? []).map(tab => tab.id).filter(positiveId)};
          const pair = await awaitMarkers(request, operation, created, urls);
          check(request, operation);
          if (focusEvents.includes(pair.windowId)) {throw new Error('WINDOW_FOCUSED');}
          watch(pair);
          return pair;
        } finally {
          chrome.windows.onFocusChanged.removeListener(onFocus);
        }
      });
    },
    activate(request) {
      return run(request, async operation => {
        checkPair(request.pair);
        const pair = request.pair;
        if (request.fromTabId === request.toTabId ||
            ![pair.first.tabId, pair.second.tabId].includes(request.fromTabId) ||
            ![pair.first.tabId, pair.second.tabId].includes(request.toTabId)) {
          throw new Error('INVALID_PAIR');
        }
        const continuous = watch(pair);
        const observation = observe(pair, request.toTabId);
        let timer;
        try {
          const window = await chrome.windows.get(pair.windowId, {populate: true});
          checkWindow(window, pair, request.fromTabId);
          observation.check();
          check(request, operation);
          continuous.check();
          continuous.sending(request.toTabId);
          observation.sending();
          operation.effectPossible = true;
          await chrome.tabs.update(request.toTabId, {active: true});
          const timeout = Promise.withResolvers();
          timer = setTimeout(() => timeout.reject(new Error('DEADLINE')),
            Math.max(0, request.deadline - Date.now()));
          await Promise.race([observation.activation, timeout.promise]);
          const after = await chrome.windows.get(pair.windowId, {populate: true});
          checkWindow(after, pair, request.toTabId);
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
      return run(request, async operation => {
        checkPair(request.pair);
        const continuous = watch(request.pair);
        const observation = observe(request.pair);
        try {
          const window = await chrome.windows.get(request.pair.windowId, {populate: true});
          checkWindow(window, request.pair, request.activeTabId);
          observation.check();
          continuous.check();
          check(request, operation);
        } finally {observation.close();}
      });
    },
    finish(request) {
      return run(request, async () => {
        try {watched?.observation.check();}
        finally {watched?.observation.close(); watched = undefined;}
      });
    },
    dispose() {watched?.observation.close(); watched = undefined;},
    discard(request) {return run(request, operation => discard(request, operation));},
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
