import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {diagnosisCapabilities, groupDiagnosisCapabilities} from "./capabilities";

beforeEach(()=>{
  for(const name of ["ALIBABA_API_KEY","A1_LLM_BASE_URL","A1_LLM_MODEL","A1_LLM_TIMEOUT_MS",
    "B1_HOST_DATASOURCE_ID","B1_HOST_DATA_FILE","B1_HOST_SHOP_ID","B1_HOST_BINDINGS","QWENPAW_DATA_API_TOKEN"])vi.stubEnv(name,undefined);
});

it("单店和跨店分别启用，未绑定范围不能回退至单店或开启单店补数功能",()=>{
  vi.stubEnv("ALIBABA_API_KEY","workbook");
  vi.stubEnv("B1_HOST_BINDINGS",JSON.stringify({
    shops:{one:{datasourceId:"single", dataFile:"/data/one.sqlite"}},
    groups:{all:{datasourceId:"many", dataFile:"/data/all.sqlite"}},
  }));
  expect(groupDiagnosisCapabilities("all").chatEnabled).toBe(false);
  vi.stubEnv("QWENPAW_DATA_API_TOKEN","chat");
  expect(diagnosisCapabilities("one")).toEqual({chatEnabled:true,workbookEnabled:true});
  expect(groupDiagnosisCapabilities("all")).toEqual({chatEnabled:true,workbookEnabled:false});
  expect(groupDiagnosisCapabilities("one")).toEqual({chatEnabled:false,workbookEnabled:false});
  expect(diagnosisCapabilities("all").chatEnabled).toBe(false);
});
afterEach(()=>vi.unstubAllEnvs());

it("工作台只接收配置是否可用。报表模型、当前门店对话互相独立",()=>{
  expect(diagnosisCapabilities("a")).toEqual({chatEnabled:false,workbookEnabled:false});
  vi.stubEnv("ALIBABA_API_KEY","workbook");
  vi.stubEnv("B1_HOST_SHOP_ID","a");
  vi.stubEnv("B1_HOST_DATASOURCE_ID","local");
  vi.stubEnv("B1_HOST_DATA_FILE","/data/a.sqlite");
  expect(diagnosisCapabilities("a")).toEqual({chatEnabled:false,workbookEnabled:true});
  vi.stubEnv("QWENPAW_DATA_API_TOKEN","chat");
  expect(diagnosisCapabilities("a")).toEqual({chatEnabled:true,workbookEnabled:true});
  expect(diagnosisCapabilities("b")).toEqual({chatEnabled:false,workbookEnabled:true});
  vi.stubEnv("ALIBABA_API_KEY","  ");
  expect(diagnosisCapabilities("a")).toEqual({chatEnabled:true,workbookEnabled:false});
  vi.stubEnv("B1_HOST_DATA_FILE","relative.sqlite");
  expect(diagnosisCapabilities("a")).toEqual({chatEnabled:false,workbookEnabled:false});
});
