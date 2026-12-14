/** 为原件生成只读预览；报告保留原生渲染，Office 文件只显示受限的纯文本与单元格。 */
import AdmZip from "adm-zip";
import ExcelJS from "exceljs";
import { parse } from "csv-parse/sync";
import type { WorkspaceItem } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { imageMimeFromBytes } from "./image-mime";
import { reportCsp,responsiveReport } from "./report-render";

const escape=(v:unknown)=>String(v??"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
function document(title:string,content:string){
  return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+escape(title)+'</title><style>body{font:15px/1.55 system-ui,sans-serif;color:#20344b;background:white;margin:16px}table{border-collapse:collapse}td{border:1px solid #d5dde6;white-space:pre-wrap;min-width:4em;padding:5px 8px}h2{font-size:16px}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>'+content+'</html>',{headers:{"Content-Type":"text/html; charset=utf-8","Content-Security-Policy":"sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'","Referrer-Policy":"no-referrer"}});
}
function table(rows:unknown[][]){
  return '<table>'+rows.map(row=>'<tr>'+row.slice(0,40).map(col=>'<td>'+escape(col)+'</td>').join("")+'</tr>').join("")+'</table>';
}
export async function previewWorkspace(item:WorkspaceItem,bytes:Buffer):Promise<Response> {
  const headers={"Content-Type":item.mime,"X-Content-Type-Options":"nosniff","Content-Security-Policy":"sandbox; default-src 'none'; frame-ancestors 'self'","Referrer-Policy":"no-referrer"};
  if(item.mime==="text/html" && item.kind==="result")
    return new Response(responsiveReport(bytes.toString("utf8")),{headers:{...headers,"Content-Type":"text/html; charset=utf-8","Content-Security-Policy":reportCsp}});
  if(item.mime.startsWith("image/"))return new Response(new Uint8Array(bytes),{headers:{...headers,"Content-Type":imageMimeFromBytes(bytes)}});
  if(item.mime==="application/pdf")return new Response(new Uint8Array(bytes),{headers});
  try {
    if(item.mime==="text/csv"){
      const rows=parse(bytes,{bom:true,relax_column_count:true,skip_empty_lines:true,to:31,max_record_size:131072}) as string[][];
      return document(item.title,'<p>预览前 31 行、前 40 列</p>'+table(rows));
    }
    if(item.title.toLowerCase().endsWith(".xlsx")||item.title.toLowerCase().endsWith(".docx")){
      const zip=new AdmZip(bytes),entries=zip.getEntries();
      if(entries.length>2000||entries.reduce((sum,e)=>sum+e.header.size,0)>48*1024*1024)throw new ShopError(413,"展开后内容较大，请下载原件查看。");
      if(item.title.toLowerCase().endsWith(".docx")){
        const entry=zip.getEntry("word/document.xml");if(!entry)throw Error("docx");
        const paras=zip.readAsText(entry).split(/<\/w:p>/).slice(0,120).map(p=>
          [...p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map(m=>
            m[1].replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&quot;",'"').replaceAll("&apos;","'").replaceAll("&amp;","&")).join(""));
        return document(item.title,paras.map(p=>'<p>'+escape(p)+'</p>').join(""));
      }
      const book=new ExcelJS.Workbook();
      await book.xlsx.load(bytes as unknown as Parameters<typeof book.xlsx.load>[0]);
      const blocks=book.worksheets.slice(0,20).map(sheet=>{
        const rows:string[][]=[];
        for(let n=1;n<=Math.min(sheet.rowCount,31);n++){
          const row=sheet.getRow(n),cells:string[]=[];
          for(let c=1;c<=Math.min(row.cellCount,40);c++)cells.push(row.getCell(c).text);
          rows.push(cells);
        }
        return "<h2>"+escape(sheet.name)+"</h2>"+table(rows);
      });
      return document(item.title,"<p>预览前 20 张工作表，每表前 31 行、40 列</p>"+blocks.join(""));
    }
    if(item.mime.startsWith("text/")||item.mime==="application/json")
      return new Response(bytes.toString("utf8"),{headers:{...headers,"Content-Type":"text/plain; charset=utf-8"}});
    throw new ShopError(415,"此格式请下载原件查看。");
  }catch(error){
    if(error instanceof ShopError) throw error;
    throw new ShopError(422,"原件已保存，但无法生成预览，请下载后查看。");
  }
}
