// @vitest-environment node
/** C1 工作进程只接收固定形状的诊断行，外部异常原文不能出现在日志中。 */
import { expect, it } from "vitest";
import { engineDiagnostic } from "../../../scripts/c1-worker/engine.mts";

it("校验工具错误，只接受已知节点的异常元数据", /** 敏感文本与非诊断行不能误传。 */ () => {
  const event = {stage:"render_video",errorType:"ValidationError",attempt:2,field:"effects.0.kind",reason:"literal_error"};
  /** 模拟进程输出。 */
  function read(extra:Record<string,unknown>) {
    return engineDiagnostic("c1_error:"+JSON.stringify({...event,...extra}));
  }
  expect(read({})).toEqual(event);
  expect(read({field:"/tmp/file"})).toBeUndefined();
  expect(read({errorType:"private details"})?.errorType).toBe("EngineError");
  expect(read({raw:"private details"})).toBeUndefined();
  expect(read({stage:"unknown"})).toBeUndefined();
  expect(engineDiagnostic("c1_error:{")).toBeUndefined();
  expect(engineDiagnostic("render_video")).toBeUndefined();
});
