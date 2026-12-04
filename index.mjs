// magpie-junie：把 JetBrains Junie 接入 magpie 供应商 `junie`。
//
// 三种登录方式（按优先级）：
//   1. 导入本机 CLI 登录态（~/.junie/dpapi_credentials，DPAPI 解密）——最快，不用浏览器
//   2. 浏览器 PKCE（Junie CLI 同款）——没有本地 CLI 时用
//   3. API key（perm-*，从 junie.jetbrains.com/cli 获取）——兜底
//
// 请求链路（两种，由 options.bridgeUrl 选择）：
//   A. 直连上游：loader.fetch 把标准请求发到 ingrazzio-cloud-prod.labs.jb.gg
//      （见 lib/fetch.mjs）。需代理，且账号要有有效订阅；license=NONE 会被 403。
//   B. 本地桥接（推荐给 free tier）：options.bridgeUrl 指向 bridge-server.mjs，
//      后端调 CLI headless 的 junie-lite 通道（见 bridge-server.mjs）。
//
// 注意：上游对中国 IP 直连返回 403，需宿主/Node 开启代理（NODE_USE_ENV_PROXY=1）。

import { PROVIDER, DISPLAY_NAME } from "./lib/constants.mjs"
import { MODELS, configModels } from "./lib/models.mjs"
import { readCliCredentials } from "./lib/credentials.mjs"
import { startPkceLogin, refreshAccessToken } from "./lib/auth.mjs"
import { makeFetch } from "./lib/fetch.mjs"
import { usageHook } from "./lib/usage.mjs"
import { proxyFetch } from "./lib/proxy.mjs"

const MAX_CONCURRENCY = 2

/** 把 CLI 凭据或 PKCE 结果规范化成 magpie 的 success 结果。 */
function success(auth) {
  return { type: "success", ...auth }
}

export async function JuniePlugin(input, options = {}) {
  // plugins.json 里该插件项的 options，闭包捕获，所有 hook 共用。
  const pluginOptions = options ?? {}
  return {
    config: async (cfg = {}) => {
      cfg.provider ??= {}
      // 桥接模式下只暴露 CLI 能跑的模型（声明同 provider.models：多模态 + variants）。
      const opts = pluginOptions
      const bridgeModel = {
        "junie-lite": {
          name: "GPT-6-Luna (Junie Lite)",
          // 上下文/输出都是 2026-12-04 实测：844k prompt 接受、1.1M 拒（context_length_exceeded），
          // 输出预算超过 ~16k 模型开始自拒（自报 16377），故 output 保持 16384。
          limit: { context: 1000000, output: 16384 },
          tool_call: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          reasoning: true,
          variants: {
            none: { reasoningEffort: "none" },
            low: { reasoningEffort: "low" },
            medium: { reasoningEffort: "medium" },
            high: { reasoningEffort: "high" },
            xhigh: { reasoningEffort: "xhigh" },
            max: { reasoningEffort: "max" },
          },
        },
      }
      const models = opts.bridgeUrl ? bridgeModel : configModels(opts)
      cfg.provider[PROVIDER] ??= {
        name: DISPLAY_NAME,
        npm: "@ai-sdk/openai-compatible", // chat completions
        api: opts.bridgeUrl ?? "https://ingrazzio-cloud-prod.labs.jb.gg/v1",
        models,
      }
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: MAX_CONCURRENCY,
      refreshLead: 90_000,

      methods: [
        {
          type: "api",
          label: "从本机 Junie CLI 导入登录态",
          async authorize() {
            const r = await readCliCredentials()
            if (!r.ok) {
              return { type: "failed", error: `未找到可用的 Junie CLI 登录态（${r.reason}）。` }
            }
            // api 的 authorize 支持直接返回 success（文档明确）；把 CLI 的 OAuth
            // token 打包成 key 存起来。桥接模式不用它鉴权，但保留供直连模式使用。
            return {
              type: "success",
              key: r.auth.access,
              metadata: {
                ...(r.auth.metadata ?? {}),
                cliAuth: r.auth,
              },
            }
          },
        },
        {
          type: "oauth",
          label: "浏览器登录（JetBrains 账号）",
          async authorize() {
            try {
              const r = await startPkceLogin()
              return {
                url: r.url,
                instructions: r.instructions,
                method: r.method,
                callback: r.callback,
              }
            } catch (err) {
              return { type: "failed", error: `无法开始登录：${String(err?.message ?? err).slice(0, 500)}` }
            }
          },
        },
        {
          type: "api",
          label: "Junie API key (perm-*)",
          placeholder: "perm-…",
        },
      ],

      async loader(getAuth, provider) {
        const auth = await getAuth().catch(() => null)
        // options 来自 plugins.json 的该项；magpie 也可能把它挂在 provider.options 上。
        const options = { ...pluginOptions, ...(provider?.options ?? {}) }
        if (options.bridgeUrl) {
          // 本地桥接模式：后端是 CLI headless，它自己持有 Junie 登录态，
          // 所以这里**不要求 magpie 侧登录**，任何账号状态都能转发。
          const base = String(options.bridgeUrl).replace(/\/+$/, "")
          return {
            baseURL: base,
            apiKey: "local",
            fetch: (input, init) => {
              const u = new URL(String(input))
              const target = new URL(base)
              u.protocol = target.protocol
              u.host = target.host
              return proxyFetch(u.toString(), init, { proxy: false })
            },
          }
        }
        return {
          baseURL: "https://ingrazzio-cloud-prod.labs.jb.gg/v1",
          apiKey: auth.access ?? auth.key,
          fetch: makeFetch(auth, options),
        }
      },

      async refresh(auth) {
        return refreshAccessToken(auth)
      },

      async usage(getAuth) {
        return usageHook(getAuth)
      },
    },

    provider: {
      id: PROVIDER,
      async models(providerModels, { auth } = {}) {
        if (pluginOptions.bridgeUrl) {
          // junie-lite 的 wire 模型是 gpt-6-luna（2026-11-28 实测）：原生多模态（图像输入）
          // + 原生 tool call + reasoning effort（12-04 探针：reasoning.effort 200，
          //   1x1 图 input_image 200 且正确识别颜色）。variants 驱动 magpie 的推理强度
          //   选择器，每个 variant 只是给请求带 reasoning_effort 字段，由桥映射成
          //   Responses 的 reasoning.effort。
          // limit 也是 12-04 实测：844k prompt 接受、1.1M 拒（context_length_exceeded）；
          // 输出预算 >~16k 模型开始自拒（自报 16377），output 取 16384。
          return {
            "junie-lite": {
              name: "GPT-6-Luna (Junie Lite)",
              limit: { context: 1000000, output: 16384 },
              tool_call: true,
              modalities: { input: ["text", "image"], output: ["text"] },
              reasoning: true,
              variants: {
                none: { reasoningEffort: "none" },
                low: { reasoningEffort: "low" },
                medium: { reasoningEffort: "medium" },
                high: { reasoningEffort: "high" },
                xhigh: { reasoningEffort: "xhigh" },
                max: { reasoningEffort: "max" },
              },
            },
          }
        }
        // 模型目录来自 junie-api 抓包快照；真机探测到新 id 时在这里合并。
        // 失败时保留原列表（magpie 约定）。
        if (!auth) return providerModels
        return { ...providerModels, ...configModels() }
      },
    },
  }
}

// 入口纪律：只导出插件函数 + default；辅助函数放 lib/ 和 _internal。
export const _internal = { MODELS, configModels, readCliCredentials, startPkceLogin, makeFetch, usageHook }

export default { id: PROVIDER, server: JuniePlugin }
