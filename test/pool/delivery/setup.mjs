import { getRunnerName } from '@cloudflare/vitest-plugin';

export default function setup(project) {
  // Both tail consumers must point to the name Vitest assigned the platform Worker.
  project.provide('consumer', getRunnerName(project));
}
