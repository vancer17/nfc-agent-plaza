/** 经营回答中的文件链接只做地址解析与访问范围判断，不改写 Markdown 布局。 */
export type AttachmentRef={path:string;label:string};
export function registeredPath(href?:string):string|undefined {
  if(!href?.startsWith("#artifact:"))return;
  let path:string;
  try{path=decodeURIComponent(href.slice("#artifact:".length));}catch{return;}
  if(path.length>1024||/[\\:\p{Cc}]/u.test(path)||path.split("/").some(part=>!part||part==="."||part===".."))return;
  return path;
}
export const isPublicArtifact=(path:string)=>/\.(csv|xlsx|pdf|docx|md|txt|jpe?g|png|webp|html?)$/i.test(path)||path.startsWith("uploads/");
