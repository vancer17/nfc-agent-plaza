/** 导出编辑稿回归：真实 FFmpeg 验证源入点、字幕、消音、画幅与顾客归属。 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createShop, saveShop } from "@/server/shops/store";
import { probe } from "@/server/media/processing";
import { exportWork } from "./export-work";
import { insertAsset, mediaPath, saveRecord } from "./library";

function decode(path: string, at: string, args: string[]): Buffer {
  return execFileSync("ffmpeg", ["-loglevel","error","-threads","1","-ss",at,"-i",path,...args,"pipe:1"],{maxBuffer:5*1024*1024});
}

/** 在对应的声音区间求均方根，避免仅凭输出存在音轨判断是否保留了声音。 */
function volume(path: string, at: string): number {
  const pcm = decode(path,at,["-t","0.3","-vn","-ac","1","-ar","8000","-f","f32le"]);
  let total = 0;
  for (let i=0;i+3<pcm.length;i+=4) total += pcm.readFloatLE(i)**2;
  return Math.sqrt(total / (pcm.length/4));
}

it("保存的镜头能按精确入点、字幕和逐段声音导出为私有 MP4", async () => {
  const dir = mkdtempSync(join(tmpdir(),"a2-export-"));
  try {
    vi.stubEnv("SHOP_DATA_DIR", join(dir,"shops"));
    vi.stubEnv("A2_DATA_DIR", join(dir,"library"));
    const shop = createShop("merchant",{name:"试映店",category:"restaurant"});
    const card = saveShop("merchant",shop.merchant.id,{...shop,status:"active",enabledApps:["a2"]}).cards[0].cardId;
    const id = "usr_colors", source = mediaPath(id,"video");
    execFileSync("ffmpeg", ["-loglevel","error", ...["red","green","blue"].flatMap(c => ["-f","lavfi","-i","color=c="+c+":size=108x192:rate=30:duration=1"]),
      "-f","lavfi","-i","sine=frequency=540:duration=3","-filter_complex","[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map","[v]","-map","3:a","-threads","1","-c:v","libx264","-c:a","aac",source]);
    insertAsset("one",{id,kind:"video",name:"三色片段",frames:90,width:108,height:192,bytes:10000});
    const base = {assetId:id, durationFrames:30,fit:"contain",replaceable:false};
    const work = saveRecord("one",{kind:"work",cardId:card,platform:"douyin",name:"二镜试映",
      shots:[{...base,id:"green",startFrame:30,text:"我的到店记录",muted:false},{...base,id:"blue",startFrame:60,text:"",muted:true}]});
    await expect(exportWork("other",work.id)).rejects.toThrow(/未找到/);
    const res = await exportWork("one",work.id);
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(res.headers.get("content-disposition")).toContain("attachment;");
    const target = join(dir,"out.mp4");
    writeFileSync(target,Buffer.from(await res.arrayBuffer()));
    const meta = await probe(target);
    expect(meta.streams.find(s=>s.codec_type==="video")).toMatchObject({width:720,height:1280,nb_frames:"60"});
    expect(Number(meta.format?.duration)).toBeCloseTo(2,1);
    const first=decode(target,"0.4",["-frames:v","1","-vf","crop=600:120:60:1010","-f","rawvideo","-pix_fmt","rgb24"]);
    const second=decode(target,"1.4",["-frames:v","1","-vf","crop=600:120:60:1010","-f","rawvideo","-pix_fmt","rgb24"]);
    expect(first[1]).toBeGreaterThan(90);
    expect(second[2]).toBeGreaterThan(210);
    let firstWhite=0, secondWhite=0;
    for (let i=0;i<first.length;i+=3) {
      if (Math.min(first[i],first[i+1],first[i+2])>175) firstWhite++;
      if (Math.min(second[i],second[i+1],second[i+2])>175) secondWhite++;
    }
    expect(firstWhite).toBeGreaterThan(300);
    expect(secondWhite).toBe(0);
    expect(volume(target,"0.25")).toBeGreaterThan(0.025);
    expect(volume(target,"1.25")).toBeLessThan(0.001);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir,{recursive:true,force:true});
  }
});
