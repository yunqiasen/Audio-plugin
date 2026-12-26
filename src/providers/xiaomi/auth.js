import { redactSecrets } from '../../shared/errors.js';
import { resolveTimeoutMs } from '../../shared/http.js';
import { XIAOMI_PROVIDER_ID } from './catalog.js';
import { xiaomiFetchJson } from './upstream.js';

export function createXiaomiAuth({ baseUrl, options = {}, createFetcher }) {
  return {
    provider: XIAOMI_PROVIDER_ID,
    methods: [
      {
        type: 'api',
        label: 'Xiaomi API Key',
        labels: { zh: '小米 MiMo API 密钥' },
        prompts: [
          {
            type: 'password',
            key: 'apiKey',
            message: 'Xiaomi MiMo API Key',
            messages: { zh: '请输入小米 MiMo API Key' },
            placeholder: 'Paste your Xiaomi MiMo API key',
          },
        ],
        async authorize(inputs = {}, context = {}) {
          const apiKey = typeof inputs?.apiKey === 'string' ? inputs.apiKey.trim() : '';
          if (!apiKey) {
            return { type: 'failed', error: 'Xiaomi API Key 不能为空' };
          }
          const secrets = [apiKey];
          const timeoutMs = resolveTimeoutMs(options, 'health', 30_000);
          try {
            const modelsPayload = await xiaomiFetchJson({
              baseUrl,
              path: '/models',
              method: 'GET',
              apiKey,
              requireStatus200: true,
              signal: context?.signal,
              timeoutMs,
              secrets,
            });
            if (!Array.isArray(modelsPayload?.data)) {
              return { type: 'failed', error: 'Xiaomi API Key 测活失败：/models 返回格式异常' };
            }
          } catch (error) {
            const reason = redactSecrets(
              error instanceof Error ? error.message : String(error),
              secrets,
            );
            return {
              type: 'failed',
              error: `Xiaomi API Key 测活失败：${reason}`,
            };
          }

          return {
            type: 'success',
            key: apiKey,
          };
        },
      },
    ],
    async loader(getAuth) {
      const authRecord = await getAuth();
      const apiKey = typeof authRecord?.key === 'string' ? authRecord.key.trim() : '';
      return {
        baseURL: baseUrl,
        apiKey,
        fetch: createFetcher({
          baseUrl,
          apiKey,
          options,
        }),
      };
    },
  };
}
