/** 为尚未刷新的旧客户端明确标记访问码入口已停用，不读取口令或签发会话。 */
export function POST(): Response {
  return Response.json({ error: "请刷新页面并使用经营账号登录。" }, {
    status: 410, headers: { "Cache-Control": "private, no-store" },
  });
}
