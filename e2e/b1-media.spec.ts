import {randomUUID} from "node:crypto";
import {expect,test} from "@playwright/test";

test("历史原图使用缩略图和行内引用；回答图组保持位置并按缺项单独重查",async({page})=>{
  test.setTimeout(100_000);
  await page.setViewportSize({width:390,height:844});
  const created=await page.request.post("/api/merchant/shops",{data:{name:"图片验收-"+randomUUID(),category:"restaurant"}});
  expect(created.status()).toBe(201);
  const shop=(await created.json()).shop.merchant.id,sessionId=randomUUID(),asOf=new Date().toISOString();
  const endpoint="/api/merchant/shops/"+shop+"/diagnosis/workspace";
  function item(title:string,kind:string,mime:string){
    const id=randomUUID(),base=endpoint+"?"+new URLSearchParams({sessionId,id});
    return {id,title,kind,mime,size:12288,url:base+"&format=preview",downloadUrl:base+"&format=download"};
  }
  const inputs=[1,2,3,4].map(n=>item("店面_0"+n+".jpg","upload","image/jpeg"));
  const inputLinks=inputs.map(file=>({path:"uploads/"+file.id+".jpg",item:file}));
  const inputLabels=["门头","酒水架","就餐区","卡座"];
  const inlineText="照片原件在"+inputLinks.map((r,i)=>"["+inputLabels[i]+"](#artifact:"+r.path+")").join("、")+"。请对照现场。";
  const labels=["图1 门头现状定位","图2 门头改造版式示意","图3 就餐区伞饰与灯光","图4 前场杂物与卡座","店面装修问题清单"];
  const paths=[...inputs.map((_,i)=>"data/processed/示意图/装修改造示意图_0"+(i+1)+".png"),"data/processed/店面装修问题清单.csv"];
  const links=paths.map((path,i)=>({path,item:i<3?item(path.split("/").at(-1)!,"process","image/png"):null}));
  const index=item("图片索引.csv","result","text/csv");
  links.push({path:"exports/图片索引.csv",item:index});
  const gap=(path:string)=>({path,reason:"本轮原生目录未登记此路径"});
  const manifest=()=>({captured:true,links,gaps:links.filter(link=>!link.item).map(link=>gap(link.path))});
  const answer="## 示意图\n\n"+labels.slice(0,4).map((label,i)=>"- "+(i===2?"!":"")+"["+label+"](#artifact:"+paths[i]+")").join("\n")
    +"\n\n["+labels[4]+"](#artifact:"+paths[4]+")\n\n## 交付清单\n\n[图片索引](#artifact:exports/图片索引.csv)";
  const meta={id:sessionId,title:"门店装修诊断",period:"week",asOf,updatedAt:asOf,kind:"diagnosis",status:"done"};
  await page.route("**/diagnosis/chat/history**",route=>{
    const detail=new URL(route.request().url()).searchParams.has("sessionId");
    return route.fulfill({json:detail?{session:{...meta,turns:[
      {question:"请看看门店",answer:inlineText,turnId:"source-photos",progress:[],workspaceFileIds:inputs.map(i=>i.id)},
      {question:"给一些改造示意",answer,turnId:"result-photos",progress:[]}]}}:{sessions:[meta]}});
  });
  await page.route("**/diagnosis/chat/report?**",route=>route.fulfill({json:{report:null}}));
  const retried:string[]=[];
  await page.route("**/diagnosis/workspace**",route=>{
    const q=new URL(route.request().url()).searchParams;
    if(route.request().method()==="PATCH"){
      const path=route.request().postDataJSON().path;retried.push(path);
      if(path===paths[3])links[3].item=item("装修改造示意图_04.png","process","image/png");
      return route.fulfill({json:manifest()});
    }
    if(q.get("format")==="preview"&&q.get("id")===index.id)return route.fulfill({contentType:"text/plain; charset=utf-8",body:"照片名称,拍摄位置\n店面_01,门头"});
    if(q.get("format")==="preview")return route.fulfill({contentType:"image/png",
      body:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAwAAAAJCAIAAACJ2loDAAAAGElEQVR4nGOUnLqMgRBgIqhiVBEDAwMDAMQgAWYKFMahAAAAAElFTkSuQmCC","base64")});
    if(q.get("view")==="input-files")return route.fulfill({json:{items:inputs}});
    if(q.get("view")==="turn-media")return route.fulfill({json:q.get("turnId")==="source-photos"?{captured:true,links:inputLinks,gaps:[]}:manifest()});
    return route.fulfill({json:{items:[]}});
  });
  await page.goto("/agents/operation-diagnosis?"+new URLSearchParams({shop,sessionId,asOf,period:"week"}));
  const original=page.getByLabel("本条消息的附件"),source=page.locator("#b1-turn-source-photos"),final=page.locator("#b1-turn-result-photos");
  const thumb=original.locator("button[data-photo]");
  await expect(thumb).toHaveCount(4);
  const geometry=await original.evaluate(el=>{const tiles=Array.from(el.querySelectorAll("button[data-photo]")).map(x=>x.getBoundingClientRect());
    return {first:tiles[0].width,lastTop:tiles.at(-1)!.top,firstTop:tiles[0].top,bottom:el.getBoundingClientRect().bottom};});
  expect(geometry.first).toBeLessThanOrEqual(66);expect(geometry.lastTop).toBeCloseTo(geometry.firstTop,0);
  const bubble=await source.getByText("请看看门店",{exact:true}).boundingBox();
  expect(bubble!.y).toBeGreaterThanOrEqual(geometry.bottom-1);
  const text=source.locator("p").filter({hasText:"照片原件在"});
  await expect(text).toHaveText("照片原件在门头、酒水架、就餐区、卡座。请对照现场。");
  await expect(text.locator("img")).toHaveCount(0);
  const dialog=page.getByRole("dialog",{name:"图片查看器"});
  await thumb.first().click();
  await expect(dialog.getByText("用户原图 · 1 / 4")).toBeVisible();
  await dialog.getByRole("button",{name:"下一张"}).click();
  await expect(dialog.getByRole("img",{name:"店面_02.jpg"})).toBeVisible();
  await dialog.getByRole("button",{name:"放大图片"}).click();
  await expect(dialog.getByRole("button",{name:"适应屏幕"})).toHaveAttribute("aria-pressed","true");
  await page.keyboard.press("Escape");
  const sourceRef=text.getByRole("button",{name:"查看原图：就餐区"});
  await sourceRef.click();
  await expect(dialog.getByRole("link",{name:"下载图片"})).toHaveAttribute("href",inputs[2].downloadUrl);
  await page.keyboard.press("Escape");
  await expect(sourceRef).toBeFocused();
  const gallery=final.getByRole("figure",{name:"回答展示图"});
  await expect(gallery).toHaveCount(1);
  await expect(gallery.locator("img")).toHaveCount(1);
  await expect(gallery).toContainText("1 / 3");
  await gallery.getByRole("button",{name:"下一张展示图"}).click();
  const current=gallery.getByRole("button",{name:"查看大图："+labels[1]});
  await current.click();
  await expect(dialog.getByRole("link",{name:"下载图片"})).toHaveAttribute("href",links[1].item!.downloadUrl);
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("link",{name:"下载图片"})).toHaveAttribute("href",links[2].item!.downloadUrl);
  await page.keyboard.press("Escape");
  await final.getByRole("button",{name:"重新核对 "+labels[4]}).click();
  await expect.poll(()=>retried).toEqual([paths[4]]);
  await final.getByRole("button",{name:"重新核对 "+labels[3]}).click();
  await expect(gallery).toContainText("2 / 4");
  await expect(current).toBeVisible();
  const delivery=final.getByRole("link",{name:"图片索引",exact:true});
  await expect(delivery).toHaveAttribute("href",index.url);await delivery.click();
  const preview=page.getByRole("dialog",{name:"文件预览"});
  await expect(preview.frameLocator("iframe").locator("body")).toContainText("店面_01,门头");
  await expect(preview.getByRole("link",{name:"下载 图片索引.csv"})).toHaveAttribute("href",index.downloadUrl);
  await preview.getByRole("button",{name:"关闭文件预览"}).click();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.reload();
  await expect(thumb).toHaveCount(4);await expect(gallery).toContainText("/ 4");await expect(gallery.locator("img")).toHaveCount(1);
});
