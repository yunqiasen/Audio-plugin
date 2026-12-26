import { redactSecrets } from '../../shared/errors.js';
import { resolveTimeoutMs } from '../../shared/http.js';
import { NOIZ_PROVIDER_ID } from './catalog.js';
import { extractEmailFromKey, noizFetchJson, normalizeNoizApiKey } from './upstream.js';

export function createNoizAuth({ baseUrl, options = {}, createFetcher }) {
  return {
    provider: NOIZ_PROVIDER_ID,
    methods: [
      {
        type: 'api',
        label: 'Noiz API Key',
        labels: { zh: 'Noiz API 密钥' },
        prompts: [
          {
            type: 'password',
            key: 'apiKey',
            message: 'Noiz API Key',
            messages: { zh: '请输入 Noiz API Key' },
            placeholder: 'Paste your Noiz API key (raw or base64)',
          },
        ],
        async authorize(inputs = {}, context = {}) {
          const rawInput = typeof inputs?.apiKey === 'string' ? inputs.apiKey.trim() : '';
          if (!rawInput) {
            return { type: 'failed', error: 'Noiz API Key 不能为空' };
          }
          const normalizedKey = normalizeNoizApiKey(rawInput);
          const secrets = [rawInput, normalizedKey];
          const timeoutMs = resolveTimeoutMs(options, 'health', 30_000);
          try {
            await noizFetchJson({
              baseUrl,
              path: '/voices?skip=0&limit=1',
              method: 'GET',
              apiKey: normalizedKey,
              requireStatus200: true,
              signal: context?.signal,
              timeoutMs,
              secrets,
            });
          } catch (error) {
            const reason = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
            return {
              type: 'failed',
              error: `Noiz API Key 测活失败：${reason}`,
            };
          }

          const email = extractEmailFromKey(normalizedKey);
          if (email) {
            return {
              type: 'success',
              key: normalizedKey,
              accountId: email,
              metadata: { email },
            };
          }
          return {
            type: 'success',
            key: normalizedKey,
          };
        },
      },
    ],
    async loader(getAuth) {
      const authRecord = await getAuth();
      const normalizedKey = normalizeNoizApiKey(authRecord?.key || '');
      return {
        baseURL: baseUrl,
        apiKey: normalizedKey,
        fetch: createFetcher({
          baseUrl,
          apiKey: normalizedKey,
          options,
        }),
      };
    },
  };
}
