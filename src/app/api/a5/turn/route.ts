/** 店长对话与意向操作。先取得当前会话的轮次，再异步运行，最后提交仍然有效的结果。 */
import { answerQuestion } from "@/server/a5/agent";
import { beginTurn, confirmTurn, failTurn, turnSchema } from "@/server/a5/session";
import { directAction } from "@/server/a5/tools";
import { readShopJson, sameShopOrigin, shopEndpoint } from "@/server/shops/http";

/** 手动调整与自然语言问答共享会话、发布版本和意向。 */
export async function POST(request: Request): Promise<Response> {
  return shopEndpoint(/** 失败不提交临时选择，不让旧任务覆盖新一轮。 */ async () => {
    sameShopOrigin(request);
    const input = turnSchema.parse(await readShopJson(request));
    const state = beginTurn(request, input);
    if (input.turn === state.latest) return Response.json(state.conversation.result);
    try {
      const next = input.action.kind === "ask"
        ? await answerQuestion(request, input, state, input.action.text)
        : directAction(state, input.turn, input.action);
      confirmTurn(request, input, next);
      return Response.json(next.result);
    } catch (error) {
      failTurn(input);
      throw error;
    }
  });
}
