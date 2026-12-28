// Limits for the tests' waits. One that never ends would last until the job's own limit, and nothing would say what was missing.
import { spawnSync } from 'node:child_process';

// Settles as the promise does, or fails after so many milliseconds and says what it waited for. More is asked for only then.
export function within(promise, what, limit = 60_000, more = () => '') {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`waited ${limit / 1000} s for ${what}${more()}`)), limit);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// spawnSync, but a program that doesn't end in time is stopped, and the error has what it said.
export function runWithin(what, program, words, options, limit = 180_000) {
  const ended = spawnSync(program, words, { encoding: 'utf8', ...options, timeout: limit, killSignal: 'SIGKILL' });
  if (ended.error?.code === 'ETIMEDOUT') throw new Error(`waited ${limit / 1000} s for ${what} to end\n${ended.stdout}${ended.stderr}`);
  if (ended.error) throw ended.error;
  return ended;
}
