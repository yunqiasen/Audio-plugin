import { createNoizProvider } from './src/providers/noiz/index.js';
import { noizFetchJson } from './src/providers/noiz/upstream.js';

export const NoizProvider = createNoizProvider();

export const _internal = Object.freeze({
  createNoizProvider,
  noizFetchJson,
});
