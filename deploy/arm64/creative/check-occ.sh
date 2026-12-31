#!/bin/sh
# 与 Web 同等约束，除只读 OCC 外只用临时文件系统，输入完全合成。
set -eu
docker run -i --rm --network none --read-only --user 1000:1000 \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --cpus 3 --memory 2400m \
  --tmpfs /tmp:rw,noexec,nosuid,size=512m,mode=1777 \
  --mount "type=bind,source=${PLAZA_STATE_ROOT:-/var/lib/plaza-q1}/a2-occ,target=/opt/openchatcut-a2,readonly" \
  --entrypoint node "${PLAZA_WEB_IMAGE:?请指定已校验的 Web 镜像}" --input-type=module <<'JS'
import {strict as assert} from "node:assert";
import {execFileSync} from "node:child_process";
import {mkdirSync} from "node:fs";
const dir="/tmp/work";
const play="/tmp/preview.mp4";
const env={
  HOME:dir+"/home", TMPDIR:dir+"/tmp", NODE_ENV:"production", LANG:"C.UTF-8", PATH:process.env.PATH,
  OPENCHATCUT_DEV_PROFILE_ID:"bdce4b81-7fc2-4760-9bab-ab734ac070d1",
  OPENCHATCUT_DATA_DIR:dir+"/store", CC_BROWSER_EXECUTABLE:"/usr/bin/chromium", OPENCHATCUT_RENDER_CONCURRENCY:"2"
};
for (const path of [env.HOME, env.TMPDIR]) mkdirSync(path,{recursive:true});
function run(input) {
  const response=JSON.parse(execFileSync("flock",["-F","-n",dir+"/lock",process.execPath,"--import","tsx","/app/scripts/a2-occ/worker.mjs",dir],{
    cwd:"/opt/openchatcut-a2", env, timeout:310000, input:JSON.stringify(input), stdio:["pipe","pipe","inherit"]
  }));
  assert.ok(response.ok,response.error);
  return response.value;
}
const asset={id:"probe",name:"probe",path:"/tmp/source.mp4",kind:"video"};
execFileSync("ffmpeg",["-loglevel","error","-f","lavfi","-i","color=blue:s=90x160:r=30:d=1",
  "-f","lavfi","-i","sine=frequency=440:duration=1","-threads","1","-c:v","libx264","-c:a","aac",asset.path]);
const view=run({action:"open",seed:{name:"离线验证",clips:[{asset,startFrame:0,durationFrames:30}]}});
assert.equal(view.totalFrames,30);
const next=run({action:"edit",baseVersion:1,operations:[{type:"caption.add",text:"营业",startFrame:6,durationFrames:12,position:"center"}]});
assert.equal(next.version,2);
console.log("OCC open and edit OK");
run({action:"render",baseVersion:2,preview:true,resultFile:play});
const {streams}=JSON.parse(execFileSync("ffprobe",["-v","error","-show_entries","stream=codec_name,width,height,nb_frames","-of","json",play]));
assert.equal(streams[0].codec_name,"h264");
assert.equal(streams[0].nb_frames,"30");
assert.equal(streams[1].codec_name,"aac");
const pixels=execFileSync("ffmpeg",["-v","error","-i",play,"-vf","select='eq(n,5)+eq(n,6)+eq(n,17)+eq(n,18)'",
  "-vsync","0","-f","rawvideo","-pix_fmt","rgb24","pipe:1"],{maxBuffer:8*1024*1024});
const size=streams[0].width*streams[0].height*3;
const white=[0,1,2,3].map(i=>{
  let count=0;
  for(let p=i*size;p<(i+1)*size;p+=3) if(Math.min(pixels[p],pixels[p+1],pixels[p+2])>190) count++;
  return count>100;
});
assert.deepEqual(white,[false,true,true,false]);
console.log("OCC 30-frame H.264/AAC render and Chinese caption timing OK");
JS
