// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {access, stat} from 'node:fs/promises';
import {homedir} from 'node:os';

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
        if (settled) {return;}
        settled = true;
        clearTimeout(deadline);
        clearTimeout(terminateTimer);
        clearTimeout(finalTimer);
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        child?.unref();
        resolve({code, stdout: Buffer.concat(chunks).toString('utf8'), timedOut, failed});
      };
      const signal = name => {
        try {
          child.kill(name);
        } catch {
          failed = true;
        }
      };
      const stop = () => {
        if (stopping || settled) {return;}
        stopping = true;
        failed = true;
        // Only the diagnostic child handle is signalled; never discovered PIDs.
        signal('SIGTERM');
        terminateTimer = setTimeout(() => {
          signal('SIGKILL');
          finalTimer = setTimeout(() => finish(), 100);
        }, 100);
      };
      try {
        child = spawn(file, args, {shell: false, stdio: ['ignore', 'pipe', 'pipe']});
        child.once('error', () => {
          failed = true;
          finish();
        });
        child.once('close', code => finish(code));
        for (const stream of [child.stdout, child.stderr]) {
          stream.on('error', stop);
          stream.on('data', chunk => {
            if (stopping || settled) {return;}
            size += chunk.length;
            if (size > maxBytes) {
              stop();
              return;
            }
            if (stream === child.stdout) {chunks.push(chunk);}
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
