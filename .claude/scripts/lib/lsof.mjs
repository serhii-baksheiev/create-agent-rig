import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// Resolved by ABSOLUTE path, never a bare PATH lookup of `lsof` — see
// `TASKKILL_PATH`'s own comment in check-run.mjs for why. Empty on win32,
// which has no `lsof` build to find.
const LSOF_CANDIDATES =
  process.platform === 'win32' ? [] : ['/usr/sbin/lsof', '/usr/bin/lsof', '/sbin/lsof', '/bin/lsof'];

/** The first absolute candidate that exists, or `null`: without one no scan can run. */
export const lsofPath = (candidates = LSOF_CANDIDATES) =>
  candidates.find((candidate) => isAbsolute(candidate) && existsSync(candidate)) ?? null;
