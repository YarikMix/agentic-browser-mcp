// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import type {ElementHandle} from '../third_party/browser.js';

// Функция сериализуется целиком и выполняется в документе исходного узла.
export async function observeInputTarget(
  node: Element,
  {pointer, prepare}: {pointer: boolean; prepare?: boolean},
): Promise<
  | 'INTERACTION_STALE_UID'
  | 'INTERACTION_UNAVAILABLE'
  | 'INTERACTION_OBSCURED'
  | 'moving'
  | 'scroll'
  | undefined
> {
  if (!node.isConnected) {
    return 'INTERACTION_STALE_UID';
  }
  if (prepare) {
    const nextFrame = (): Promise<DOMRect> => {
      const {promise, resolve} = Promise.withResolvers<DOMRect>();
      requestAnimationFrame(() => resolve(node.getBoundingClientRect()));
      return promise;
    };
    const first = await nextFrame();
    const last = await nextFrame();
    if (!node.isConnected) {
      return 'INTERACTION_STALE_UID';
    }
    if (
      first.x !== last.x ||
      first.y !== last.y ||
      first.width !== last.width ||
      first.height !== last.height
    ) {
      return 'moving';
    }
  }
  const style = getComputedStyle(node);
  if (
    node.matches(':disabled') ||
    style.visibility === 'hidden' ||
    style.visibility === 'collapse'
  ) {
    return 'INTERACTION_UNAVAILABLE';
  }
  const rects = node.getClientRects();
  let rect: DOMRect | undefined;
  for (const fragment of rects) {
    if (fragment.width > 0 && fragment.height > 0) {
      rect = fragment;
      break;
    }
  }
  if (!rect) {
    return 'INTERACTION_UNAVAILABLE';
  }
  if (
    !pointer ||
    !(node instanceof HTMLElement) ||
    window !== window.top ||
    node.getRootNode() !== document ||
    rects.length !== 1
  ) {
    return undefined;
  }
  if (
    rect.left < 0 ||
    rect.top < 0 ||
    rect.right > innerWidth ||
    rect.bottom > innerHeight
  ) {
    return prepare ? 'scroll' : undefined;
  }
  for (
    let current: Element | null = node;
    current;
    current = current.parentElement
  ) {
    const css = getComputedStyle(current);
    if (
      css.pointerEvents === 'none' ||
      css.transform !== 'none' ||
      css.rotate !== 'none' ||
      css.scale !== 'none' ||
      css.translate !== 'none' ||
      css.perspective !== 'none' ||
      css.clipPath !== 'none' ||
      css.clip !== 'auto' ||
      css.maskImage !== 'none' ||
      css.zoom !== '1' ||
      (current !== document.body &&
        current !== document.documentElement &&
        (css.overflowX !== 'visible' || css.overflowY !== 'visible'))
    ) {
      return undefined;
    }
  }
  const hit = document.elementFromPoint(
    rect.x + rect.width / 2,
    rect.y + rect.height / 2,
  );
  if (
    hit &&
    !hit.shadowRoot &&
    hit.getRootNode() === document &&
    !node.contains(hit) &&
    !hit.contains(node) &&
    node.closest('label')?.control !== hit &&
    hit.closest('label')?.control !== node
  ) {
    return 'INTERACTION_OBSCURED';
  }
  return undefined;
}

export async function waitForClickTarget(
  handle: ElementHandle<Element>,
  signal: AbortSignal,
  observe?: (facts: {stable?: boolean; scrolled?: boolean}) => void,
): Promise<void> {
  let centered = false;
  while (true) {
    signal.throwIfAborted();
    const state = await handle.evaluate(observeInputTarget, {
      pointer: true,
      prepare: true,
    });
    signal.throwIfAborted();
    if (state !== 'INTERACTION_STALE_UID') {
      observe?.({stable: state !== 'moving'});
    }
    if (!state || (centered && state === 'scroll')) {
      return;
    }
    if (state === 'INTERACTION_STALE_UID') {
      throw new Error('Click target detached before input.');
    }
    if (!centered && (state === 'scroll' || state === 'INTERACTION_OBSCURED')) {
      centered = true;
      await handle.evaluate(node => {
        node.scrollIntoView({
          block: 'center',
          inline: 'center',
          behavior: 'instant',
        });
      });
      observe?.({scrolled: true});
    }
  }
}
