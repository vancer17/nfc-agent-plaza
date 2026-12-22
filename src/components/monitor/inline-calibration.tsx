/** 工作台标定入口。保留门店标题栏，所有正常离开动作先交给当前编辑器处理。 */
"use client";

import { useRef, type JSX } from "react";
import { CalibrationEditor, type CalibrationHandle } from "./calibration/editor";
import type { MonitorShop } from "./monitor-gate";
import { MonitorHeader, type InlineTask } from "./monitor-header";
import type { DraftTarget } from "./rule-layer";

/** 编辑器只传回已保存草稿的定位信息。定格图和业务几何均不进入视频墙状态。 */
interface InlineProps {
  shopId: string;
  shops: MonitorShop[];
  onSwitch: (id: string) => void;
  sessionId: string;
  target: InlineTask;
  onReturn: (draft?: DraftTarget) => void;
}

/** 按任务延迟加载。工作台导航和切店均由外层原有入口承载。 */
export function InlineCalibration({ shopId, shops, onSwitch, sessionId, target, onReturn }: InlineProps): JSX.Element {
  const editor = useRef<CalibrationHandle>(null);
  return <div className="b-workspace-page">
    <MonitorHeader shopId={shopId} shops={shops} calibrating
      onSwitch={/** 继续编辑时保留当前门店和定格。 */ (id): void => {
        if (editor.current) editor.current.requestLeave(/** 通过离开确认后再切店。 */ (): void => onSwitch(id));
        else onSwitch(id);
      }} />
    <CalibrationEditor ref={editor} shop={shopId} task={target.task} sessionId={sessionId}
      onExit={/** 普通返回一律展示正式规则。 */ (): void => onReturn()}
      onPreview={/** 仅按同机位、同版本、同任务重新取回可见草稿。 */ (draft, frame): void => {
        onReturn({ ...target, revision: draft.version, version: frame.version });
      }} />
  </div>;
}
