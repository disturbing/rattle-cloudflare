import program from './app.wasm';
import { createObject, createWorker } from './host.mjs';

export default createWorker(program);
