import {after} from 'node:test';
import {setImmediate} from 'node:timers/promises';

if (process.env.NODE_TEST_CONTEXT === 'child-v8') {
  after(async () => {
    await setImmediate();
    await new Promise((resolve, reject) => {
      process.stdout.write('', error => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  });
}
