/** 将独占一段或一个纯附件列表的链接转成展示块。普通语句、单元格和混合列表保留 Markdown 的原始边界。 */
export type MarkdownNode={
  type:string;url?:string;value?:string;alt?:string;children?:MarkdownNode[];
  checked?:boolean|null;data?:{hName?:string;hProperties?:Record<string,string>};
};
export type AttachmentRef={path:string;label:string};
export function registeredPath(href?:string):string|undefined {
  if(!href?.startsWith("#artifact:"))return;
  let path:string;
  try{path=decodeURIComponent(href.slice("#artifact:".length));}catch{return;}
  if(path.length>1024||/[\\:\p{Cc}]/u.test(path)||path.split("/").some(part=>!part||part==="."||part===".."))return;
  return path;
}
export function visibleText(node:MarkdownNode):string {
  return node.value||node.alt||node.children?.map(visibleText).join("")||"";
}
export const isPicturePath=(path:string)=>/\.(png|jpe?g|webp)$/i.test(path);
export const isPublicArtifact=(path:string)=>/\.(csv|xlsx|pdf|docx|md|txt|jpe?g|png|webp|html?)$/i.test(path)||path.startsWith("uploads/");

/** 只接受单独的链接、格式化链接及它们之间的书写分隔符。 */
function standalone(node:MarkdownNode):AttachmentRef[]|undefined {
  if(node.type==="link"||node.type==="image"){
    const path=registeredPath(node.url);
    return path&&isPublicArtifact(path)?[{path,label:visibleText(node).trim()||path.split("/").at(-1)!}]:undefined;
  }
  if(node.type==="break" || (node.type==="text" && /^[\s·、，,；;。|]*$/u.test(node.value??"")))return [];
  if(node.checked!=null|| !["paragraph","list","listItem","strong","emphasis"].includes(node.type))return;
  const refs:AttachmentRef[]=[];
  for(const child of node.children??[]){
    const items=standalone(child);
    if(!items)return;
    refs.push(...items);
  }
  return refs;
}
/** “交付清单：[文件]”保留完整导语，并让末尾的附件独立排版。句子继续时链接保留原位。 */
function splitIntroduction(block:MarkdownNode):MarkdownNode[] {
  const children=block.children;
  if(block.type!=="paragraph"||!children||block.data)return [block];
  let start=children.length;
  while(start>0 && standalone(children[start-1]))start--;
  if(!start||start===children.length)return [block];
  const prefix=children.slice(0,start),tail=children.slice(start);
  if(!/[:：]\s*$/u.test(visibleText(prefix.at(-1)!)) || !tail.some(node=>standalone(node)?.length))return [block];
  return [{...block,children:prefix},{type:"paragraph",children:tail}];
}
export function attachmentBlocks({enabled=false,ids={}}:{enabled?:boolean;ids?:Record<string,string>}={}){
  return (root:MarkdownNode)=>{
    if(!enabled)return;
    const displayed=new Set<string>();
    function group(parent:MarkdownNode){
      if(!parent.children)return;
      const output:MarkdownNode[]=[];
      let refs:AttachmentRef[]=[];
      function flush(){
        if(!refs.length)return;
        output.push({type:"paragraph",data:{hName:"section",hProperties:{"data-b1-attachments":JSON.stringify(refs)}}});
        refs=[];
      }
      for(const child of parent.children.flatMap(splitIntroduction)){
        const standaloneRefs=standalone(child);
        if(standaloneRefs?.length){
          for(const ref of standaloneRefs){
            const identity=ids[ref.path]||ref.path;
            if(displayed.has(identity)){
              // 再次独立展示同一份资料时，保留这处文字引用，不创建第二份交付卡。
              if(refs.some(item=>(ids[item.path]||item.path)===identity))continue;
              flush();
              output.push({type:"paragraph",children:[{type:"link",url:"#artifact:"+encodeURIComponent(ref.path),children:[{type:"text",value:ref.label}]}]});
            }else{
              displayed.add(identity);refs.push(ref);
            }
          }
        }else{
          flush();
          if(child.type==="blockquote"||child.data?.hName==="details")group(child);
          output.push(child);
        }
      }
      flush();parent.children=output;
    }
    group(root);
  };
}
