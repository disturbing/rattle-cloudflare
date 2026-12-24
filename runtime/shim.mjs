import program from './app.wasm';
import { createWorker } from './host.mjs';

export default createWorker(program);
