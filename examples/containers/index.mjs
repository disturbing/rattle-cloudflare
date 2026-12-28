import { Container } from '@cloudflare/containers';
export { default } from './build/shim.mjs';

export class Echo extends Container {
  defaultPort = 8080;
  sleepAfter = '1m';
  enableInternet = false;
}
