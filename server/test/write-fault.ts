import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname } from 'node:path';
import type { TestContext } from 'node:test';
import type { Store } from '../src/store.js';

// Route state writes to an existing directory. The kernel rejects the actual
// write even for privileged test runners. Other files use their normal paths.
export function writeFault(t: TestContext, store: Store) {
  const write = fs.writeFile;
  let left = 0, failures = 0;
  fs.writeFile = async (path, data, options) => {
    if (left > 0 && String(path).startsWith(store.path + '.')) {
      left--;
      failures++;
      return write(dirname(store.path), data, options);
    }
    return write(path, data, options);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.writeFile = write; syncBuiltinESMExports(); });
  return { fail: (count = 1) => { left = count; }, reset: () => { left = 0; }, failures: () => failures };
}
