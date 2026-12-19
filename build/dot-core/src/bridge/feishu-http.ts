/**
 * 给飞书 SDK（Client / WSClient）用的 axios 实例。
 *
 * 为什么不用 SDK 默认实例：默认 axios 会读环境变量 HTTP_PROXY/HTTPS_PROXY。本机环境里残留
 * 指向 127.0.0.1:1081 的死代理，导致发卡 ECONNREFUSED 后退回 webhook 纯文本，长连接也掉线
 * 让审批按钮报「审批目标回调服务不在线」。飞书开放平台可直连，这里固定不走代理。
 * 响应解包与 SDK 自带 defaultHttpInstance 保持一致（返回 response.data）。
 */
export async function createDirectHttpInstance(): Promise<unknown> {
  const mod = await import("axios");
  const axios = ((mod as unknown as { default?: unknown }).default ?? mod) as {
    create: (config: Record<string, unknown>) => {
      interceptors: {
        response: { use: (fn: (resp: { data: unknown }) => unknown) => unknown };
      };
    };
  };
  const instance = axios.create({ proxy: false });
  instance.interceptors.response.use((resp) => resp.data);
  return instance;
}
