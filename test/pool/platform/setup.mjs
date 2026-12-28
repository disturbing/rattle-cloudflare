import { getRunnerName } from '@cloudflare/vitest-plugin';

export default function setup(project) {
  project.provide('socketPeer', getRunnerName(project));
}
