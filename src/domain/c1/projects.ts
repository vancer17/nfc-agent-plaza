import type { A2Asset, A2Record } from "@/domain/a2/model";

export interface C1Project extends A2Record {
  sourceJobId: string | null;
}
export interface C1ProjectIndex {
  projects: C1Project[];
  cards: { cardId: string; name: string }[];
}
export interface C1ProjectContext {
  record: C1Project;
  assets: A2Asset[];
  privateIds: string[];
  cardId: string;
  merchantName: string;
  sourceJobId: string | null;
}
