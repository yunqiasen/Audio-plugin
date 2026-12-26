import { createNoizProvider } from './src/providers/noiz/index.js';
import { noizFetchJson } from './src/providers/noiz/upstream.js';
import { createXiaomiProvider } from './src/providers/xiaomi/index.js';
import { xiaomiFetchJson } from './src/providers/xiaomi/upstream.js';

export const NoizProvider = createNoizProvider();
export const XiaomiProvider = createXiaomiProvider();

export const _internal = Object.freeze({
  createNoizProvider,
  createXiaomiProvider,
  noizFetchJson,
  xiaomiFetchJson,
});
