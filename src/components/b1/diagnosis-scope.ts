/** 服务端确定跨店范围，客户端只用范围键隔离标签页数据。 */
export type DiagnosisScope =
  | {shopId:string;allScopeKey?:never}
  | {shopId?:never;allScopeKey:string};

export function diagnosisStorage(scope:DiagnosisScope){
  return scope.shopId!==undefined?scope.shopId:"all:"+scope.allScopeKey;
}

export function diagnosisEndpoint(shopId?:string){
  return shopId?"/api/merchant/shops/"+encodeURIComponent(shopId)+"/diagnosis":"/api/merchant/diagnosis";
}

export function writeDiagnosisScope(url:URL,shopId?:string){
  if(shopId){
    url.searchParams.delete("scope");
    url.searchParams.set("shop",shopId);
  }else{
    url.searchParams.delete("shop");
    url.searchParams.set("scope","all");
  }
}

/** 历史、问答和推荐问题都随请求核对当前门店或跨店集合。 */
export function chatEndpoint(scope:DiagnosisScope,resource:"history"|"runs"|"starters"): string {
  const base=diagnosisEndpoint(scope.shopId)+"/chat/"+resource;
  return scope.shopId===undefined?base+"?"+new URLSearchParams({scopeKey:scope.allScopeKey}):base;
}

export function chatRequest(base:string,params:Record<string,string>,path=""){
  const [endpoint,query]=base.split("?");
  const search=new URLSearchParams(query);
  for(const [key,value] of Object.entries(params))search.set(key,value);
  return endpoint+path+(search.size?"?"+search:"");
}
