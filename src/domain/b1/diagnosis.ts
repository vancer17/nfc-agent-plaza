/** B1 工作台与私有经营诊断接口共用的数据约定。金额为人民币元，工时为实际小时。 */
import type { B1Evidence } from "./evidence";

export type B1Goal = "overview" | "staffing" | "cash" | "location";
export type B1MeasureKind = "staffing" | "cash";
export type B1Period = "week" | "lastWeek";

/** 上期/本期均按同一渠道或班次填写。revision 为服务端已保存版本，新记录传 0。 */
export interface B1MeasureInput {
  kind: B1MeasureKind;
  previous: number[];
  current: number[];
  estimated: boolean;
  revision: number;
  scope: string;
}

export interface B1LocationInput {
  kind: "location";
  label: string;
  latitude?: number;
  longitude?: number;
  save: boolean;
  revision: number;
}

export type B1Input = B1MeasureInput | B1LocationInput;

export interface B1Row {
  label: string;
  unit: string;
  previous: number | null;
  current: number | null;
}

export type B1Answer =
  | { kind: "report"; text: string; reason: string; evidenceIds: string[]; action: { label: string; href: string } | null }
  | { kind: "question"; callId: string; topic: Exclude<B1Goal, "overview">; text: string; reason: string }
  | { kind: "error" | "empty"; text: string };

export interface B1SavedWindow { period: B1Period; asOf: string; kinds: (B1MeasureKind | "chat")[] }

export interface B1View {
  savedWindows?: B1SavedWindow[];
  chatMeasures?: (B1Row & {scope:string;estimated:boolean})[];
  evidence: B1Evidence;
  inputs: {
    staffing: B1MeasureInput | null;
    cash: B1MeasureInput | null;
    location: B1LocationInput | null;
  };
  tables: Record<B1MeasureKind, B1Row[]>;
  answer: B1Answer | null;
}

export interface B1Request {
  period: B1Period;
  asOf: string;
  goal: B1Goal;
  question?: string;
  skip?: boolean;
  callId?: string;
  input?: B1Input;
}
