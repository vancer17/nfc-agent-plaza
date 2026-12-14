/** 店主上传的评价样本与原文。门店、来源、日期和引用共同约束结论。 */
export interface ReviewRecord {
  ref: string;
  source: string;
  channel: "平台评价" | "店内反馈" | "商家导入";
  date: string | null;
  stars: number | null;
  text: string;
  hasPlatformId: boolean;
}

export interface ReviewEvidence {
  kind: "reviews";
  label: string;
  datasetId: string;
  observedAt: string;
  fileName: string;
  shopName: string;
  url: string;
  total: number;
  written: number;
  dated: number;
  start: string | null;
  end: string | null;
  duplicates: number;
  otherStore: number;
  omitted: number;
  draft: number;
  anonymousRows: number;
  sources: { name: string; count: number }[];
  additionalSources: number;
  namedStore: boolean;
}

export interface ReviewPage {
  total: number;
  page: number;
  pageSize: number;
  rows: ReviewRecord[];
}
