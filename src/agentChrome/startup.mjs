// Общие проверки запуска выполняются только при новом нативном подключении.
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

import {probeCdp, probePort} from './cdp.mjs';
import {assertAgentListener, inspectRecovery, kickstart} from './recovery.mjs';
import {DoctorSystem} from './system.mjs';

const lockKey = 'agent-chrome:127.0.0.1:9333';

const diagnostics = new WeakMap();
export const agentChromeConnectionExplanations = Object.freeze({
  CANCELLED: 'Подключение к агентскому Chrome отменено.',
  TIMEOUT: 'Истекло время ожидания подключения к агентскому Chrome.',
  CONNECT_FAILED: 'Не удалось подключиться к проверенному агентскому Chrome.',
});
const explanations = Object.freeze({
  ...agentChromeConnectionExplanations,
  LISTENER_UNVERIFIED:
    'Не удалось подтвердить, что порт 9333 принадлежит агентскому Chrome Beta.',
  ENDPOINT_UNSAFE: 'Локальный CDP endpoint не прошёл проверку безопасности.',
  PORT_UNSAFE: 'Порт 9333 занят неподтверждённым слушателем.',
  STATE_UNSAFE: 'Состояние координации запуска не подтверждено.',
  RECOVERY_UNSAFE: 'Безопасность штатного запуска не подтверждена.',
  KICKSTART_FAILED:
    'LaunchAgent не подтвердил выполнение kickstart; повторный запуск не выполнялся.',
  CHECK_FAILED: 'Не удалось выполнить проверку безопасного подключения.',
});

export function getAgentChromeDiagnostic(error) {
  return error !== null &&
    (typeof error === 'object' || typeof error === 'function')
    ? diagnostics.get(error)
    : undefined;
}

export function isNativeAgentChrome({
  platform,
  marker,
  browserUrl,
  wsEndpoint,
  autoConnect,
}) {
  return (
    platform === 'darwin' &&
    marker === 'omp-stdio' &&
    /^http:\/\/127\.0\.0\.1:9333\/?$/.test(browserUrl ?? '') &&
    !wsEndpoint &&
    !autoConnect
  );
}

// Установщик только наблюдает: этот путь никогда не берёт launch lease и не вызывает recovery.
export async function probeAgentChrome({
  system = new DoctorSystem(),
  probeOptions = {},
  signal,
} = {}) {
  try {
    signal?.throwIfAborted();
    const first = await probeCdp(probeOptions);
    signal?.throwIfAborted();
    if (!first.available) {
      if (!first.refused) {
        return {status: 'blocked'};
      }
      const port = await probePort(probeOptions);
      signal?.throwIfAborted();
      return {status: port.free ? 'closed' : 'blocked'};
    }
    if (!(await assertAgentListener(system)).available) {
      return {status: 'blocked'};
    }
    signal?.throwIfAborted();
    const second = await probeCdp(probeOptions);
    signal?.throwIfAborted();
    if (
      !second.available ||
      first.webSocketUrl !== second.webSocketUrl ||
      !(await assertAgentListener(system)).available
    ) {
      return {status: 'blocked'};
    }
    signal?.throwIfAborted();
    return {status: 'ready', endpoint: second.webSocketUrl};
  } catch {
    return {status: 'blocked'};
  }
}

export async function ensureAgentChrome({
  system = new DoctorSystem(),
  locks,
  files,
  deadline,
  isAborted = () => false,
  readinessMs = 10000,
  pollMs = 100,
  probeOptions = {},
  clock = () => process.hrtime.bigint(),
}) {
  const startedAt = clock();
  let limit = deadline;
  let lease;
  const fail = (code, explanation = explanations[code]) => {
    const error = new Error(`AGENT_CHROME_${code}`);
    diagnostics.set(error, `${error.message}: ${explanation}`);
    throw error;
  };
  const active = () => {
    if (isAborted()) {
      fail('CANCELLED');
    }
    if (performance.now() >= limit) {
      fail('TIMEOUT');
    }
  };
  // Проверяем отмену после каждого await и непосредственно перед системной командой.
  const guarded = new Proxy(system, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args) => {
        active();
        if (key === 'run') {
          args[2] = {
            ...args[2],
            timeoutMs: Math.max(
              1,
              Math.min(args[2]?.timeoutMs ?? 2000, limit - performance.now()),
            ),
          };
        }
        const result = Reflect.apply(value, receiver, args);
        if (result && typeof result.then === 'function') {
          return result.then(value => {
            active();
            return value;
          });
        }
        return result;
      };
    },
  });
  const verified = async cdp => {
    if (!(await assertAgentListener(guarded)).available) {
      active();
      fail('LISTENER_UNVERIFIED');
    }
    active();
    return cdp.webSocketUrl;
  };
  const probe = async () => {
    active();
    const cdp = await probeCdp({
      ...probeOptions,
      httpTimeoutMs: Math.max(1, Math.min(2000, limit - performance.now())),
    });
    active();
    if (cdp.available) {
      return await verified(cdp);
    }
    if (!cdp.refused) {
      fail(cdp.check.code === 'cdp_timeout' ? 'TIMEOUT' : 'ENDPOINT_UNSAFE');
    }
    const port = await probePort({
      ...probeOptions,
      tcpTimeoutMs: Math.max(1, Math.min(1000, limit - performance.now())),
    });
    active();
    if (!port.free) {
      if (port.check.code === 'port_timeout') {
        fail('TIMEOUT');
      }
      const appeared = await probeCdp({
        ...probeOptions,
        httpTimeoutMs: Math.max(1, Math.min(2000, limit - performance.now())),
      });
      active();
      if (appeared.available) {
        return await verified(appeared);
      }
      fail(appeared.check.code === 'cdp_timeout' ? 'TIMEOUT' : 'PORT_UNSAFE');
    }
    return null;
  };
  const wait = async () => {
    limit = Math.min(limit, performance.now() + readinessMs);
    for (;;) {
      const ws = await probe();
      if (ws) {
        return ws;
      }
      await delay(Math.min(pollMs, Math.max(1, limit - performance.now())));
    }
  };
  try {
    const ready = await probe();
    if (ready) {
      return ready;
    }
    lease = await locks.tryAcquire(lockKey);
    active();
    if (!lease) {
      return await wait();
    }
    const location = path.join(
      await files.directory(),
      'agent-chrome-attempt.json',
    );
    active();
    const previous = await files.read(location);
    active();
    if (
      previous !== undefined &&
      (previous === null ||
        typeof previous !== 'object' ||
        Object.keys(previous).sort().join(',') !== 'expiresAt,scheduledAt' ||
        typeof previous.scheduledAt !== 'string' ||
        !/^\d{1,30}$/.test(previous.scheduledAt) ||
        typeof previous.expiresAt !== 'string' ||
        !/^\d{1,30}$/.test(previous.expiresAt))
    ) {
      fail('STATE_UNSAFE');
    }
    if (previous !== undefined) {
      const scheduledAt = BigInt(previous.scheduledAt);
      const expiresAt = BigInt(previous.expiresAt);
      if (expiresAt < scheduledAt || expiresAt - scheduledAt > 10000000000n) {
        fail('STATE_UNSAFE');
      }
      // Сравниваем начало вызова, а не время позднего получения lease; будущее после reboot устарело.
      if (scheduledAt <= clock() && startedAt < expiresAt) {
        return await wait();
      }
    }
    const rechecked = await probe();
    if (rechecked) {
      return rechecked;
    }
    const recovery = await inspectRecovery(guarded);
    active();
    const beforeLaunch = await probe();
    if (beforeLaunch) {
      return beforeLaunch;
    }
    if (recovery.inProgress) {
      return await wait();
    }
    if (!recovery.eligible) {
      const check = recovery.checks.at(-1);
      const reason = check?.code?.replace(/^recovery_/, '').toUpperCase();
      if (reason && /^[A-Z_]+$/.test(reason)) {
        fail(reason, check.message);
      }
      fail('RECOVERY_UNSAFE');
    }
    active();
    const scheduledTime = performance.now();
    limit = Math.min(limit, scheduledTime + Math.min(10000, readinessMs));
    const scheduledAt = clock();
    const expiresAt =
      scheduledAt +
      BigInt(Math.ceil(Math.max(0, limit - scheduledTime) * 1000000));
    // Публикуем фиксированную границу ДО команды: медленные запись и release её не сдвигают.
    await files.write(location, {
      scheduledAt: String(scheduledAt),
      expiresAt: String(expiresAt),
    });
    active();
    const publishedReady = await probe();
    if (publishedReady) {
      return publishedReady;
    }
    if (clock() >= expiresAt) {
      fail('TIMEOUT');
    }
    const launched = await kickstart(guarded, recovery.target);
    active();
    if (launched.status !== 'ok') {
      fail('KICKSTART_FAILED');
    }
    return await wait();
  } catch (error) {
    if (isAborted()) {
      fail('CANCELLED');
    }
    if (performance.now() >= limit) {
      fail('TIMEOUT');
    }
    if (getAgentChromeDiagnostic(error) !== undefined) {
      throw error;
    }
    fail('CHECK_FAILED');
  } finally {
    if (lease) {
      try {
        await lease.release();
      } catch {
        fail('STATE_UNSAFE');
      }
    }
    active();
  }
}
