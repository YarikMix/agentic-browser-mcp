// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {access, stat, lstat, realpath, readlink} from 'node:fs/promises';
import {homedir, hostname} from 'node:os';
import path from 'node:path';

export class DoctorSystem {
  platform() {
    return process.platform;
  }

  uid() {
    return process.getuid?.() ?? null;
  }

  home() {
    return homedir();
  }

  async isTrustedFile(file, executable = false) {
    try {
      const info = await lstat(file);
      return (
        info.isFile() &&
        info.uid === this.uid() &&
        (info.mode & 0o022) === 0 &&
        (await realpath(file)) === file &&
        (!executable || (await this.isExecutable(file)))
      );
    } catch {
      return false;
    }
  }

  async canonicalPath(file) {
    try {
      return await realpath(file);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(file);
      if (parent === file) {
        throw error;
      }
      return path.join(await this.canonicalPath(parent), path.basename(file));
    }
  }

  async profileLock(profile) {
    try {
      const link = await readlink(path.join(profile, 'SingletonLock'));
      const match = /^(.*)-([1-9]\d*)$/.exec(link);
      return {
        local: match?.[1] === hostname(),
        pid: match ? Number(match[2]) : null,
      };
    } catch (error) {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async processInfo(pid) {
    const values = [];
    for (const field of ['uid', 'command']) {
      const result = await this.run('/bin/ps', [
        '-ww',
        '-p',
        String(pid),
        '-o',
        `${field}=`,
      ]);
      if (
        result.failed ||
        result.timedOut ||
        result.code !== 0 ||
        !result.stdout.trim() ||
        /[\r\n]/.test(result.stdout.trim())
      ) {
        return null;
      }
      values.push(result.stdout.trim());
    }
    if (!/^\d+$/.test(values[0])) {
      return null;
    }
    const mapped = await this.run('/usr/sbin/lsof', [
      '-nP',
      '-a',
      '-p',
      String(pid),
      '-d',
      'txt',
      '-Ffn',
    ]);
    if (mapped.failed || mapped.timedOut || mapped.code !== 0) {
      return null;
    }
    const lines = mapped.stdout.trim().split(/\r?\n/);
    // Первый txt — исполняемый файл; последующие записи могут быть библиотеками.
    if (
      lines[0] !== `p${pid}` ||
      lines[1] !== 'ftxt' ||
      !lines[2]?.startsWith('n/')
    ) {
      return null;
    }
    return {
      uid: Number(values[0]),
      executable: lines[2].slice(1),
      command: values[1],
    };
  }

  async isExecutable(file) {
    try {
      await access(file, constants.X_OK);
      return (await stat(file)).isFile();
    } catch {
      return false;
    }
  }

  async run(file, args, {timeoutMs = 2000, maxBytes = 65536} = {}) {
    return await new Promise(resolve => {
      let child;
      let deadline;
      let terminateTimer;
      let finalTimer;
      let settled = false;
      let stopping = false;
      let timedOut = false;
      let failed = false;
      let size = 0;
      const chunks = [];
      const finish = (code = null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(deadline);
        clearTimeout(terminateTimer);
        clearTimeout(finalTimer);
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        child?.unref();
        resolve({
          code,
          stdout: Buffer.concat(chunks).toString('utf8'),
          timedOut,
          failed,
        });
      };
      const signal = name => {
        try {
          child.kill(name);
        } catch {
          failed = true;
        }
      };
      const stop = () => {
        if (stopping || settled) {
          return;
        }
        stopping = true;
        failed = true;
        // Сигналы получает только собственный диагностический процесс, не найденные PID.
        signal('SIGTERM');
        terminateTimer = setTimeout(() => {
          signal('SIGKILL');
          finalTimer = setTimeout(() => finish(), 100);
        }, 100);
      };
      try {
        child = spawn(file, args, {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.once('error', () => {
          failed = true;
          finish();
        });
        child.once('close', code => finish(code));
        for (const stream of [child.stdout, child.stderr]) {
          stream.on('error', stop);
          stream.on('data', chunk => {
            if (stopping || settled) {
              return;
            }
            size += chunk.length;
            if (size > maxBytes) {
              stop();
              return;
            }
            if (stream === child.stdout) {
              chunks.push(chunk);
            }
          });
        }
        deadline = setTimeout(() => {
          timedOut = true;
          stop();
        }, timeoutMs);
      } catch {
        failed = true;
        finish();
      }
    });
  }
}
