import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {repairProviders} from './repair-provider.mjs';
import {createCloudRepair} from './cloud-repair.mjs';
const appRoot=path.dirname(fileURLToPath(import.meta.url));
const storageRoot=path.join(appRoot,'.local-media');
const maxBytes=200*1024*1024;

export function createRepairApi(headers){
  const jobs=new Map(),token=randomBytes(24).toString('hex');let active=null;
  const json=(res,status,data)=>{res.writeHead(status,{...headers,'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
  function state(job){return{id:job.id,state:job.state,progress:job.progress,message:job.message,analysis:job.analysis,report:job.report,files:job.analysis?{original:`/api/repair/files/${job.id}/original.mp4`,audio:`/api/repair/files/${job.id}/analysis.wav`,result:`/api/repair/files/${job.id}/result.mp4`,resultAudio:`/api/repair/files/${job.id}/result.wav`,report:`/api/repair/files/${job.id}/report.json`}:null};}
  function remove(job){const target=path.resolve(job.dir);if(path.dirname(target)!==path.resolve(storageRoot)||!/^[-a-f0-9]{36}$/.test(path.basename(target)))throw new Error('Unsafe cache path');fs.rmSync(target,{recursive:true,force:true});jobs.delete(job.id);}
  function cleanup(){
    for(const job of jobs.values())if(Date.now()-job.updated>2*3600e3&&active!==job.id)remove(job);
    if(fs.existsSync(storageRoot))for(const entry of fs.readdirSync(storageRoot,{withFileTypes:true})){
      if(entry.isDirectory()&&/^[-a-f0-9]{36}$/.test(entry.name)&&!jobs.has(entry.name)){
        const dir=path.resolve(storageRoot,entry.name);
        if(path.dirname(dir)===path.resolve(storageRoot)&&Date.now()-fs.statSync(dir).mtimeMs>2*3600e3)fs.rmSync(dir,{recursive:true,force:true});
      }
    }
  }
  const cleanupTimer=setInterval(cleanup,60000);cleanupTimer.unref();cleanup();
  async function readJson(req){let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>2*1024*1024)throw new Error('分析数据超过限制');chunks.push(chunk);}return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
  const cloud=createCloudRepair({jobs,storageRoot,readJson,json,getActive:()=>active,setActive:value=>{active=value;}});
  function launch(job,action){
    if(active)throw new Error('已有任务正在处理，请等待当前任务完成');
    active=job.id;job.state=action==='prepare'?'preparing':'rendering';job.progress=0;job.updated=Date.now();job.message=action==='prepare'?'准备本机音视频…':'开始生成修复版本…';
    fs.rmSync(path.join(job.dir,'cancel'),{force:true});
    const child=spawn(process.env.STAGECUE_PYTHON||'python',['-X','utf8',path.join(appRoot,'repair_processor.py'),action,job.dir],{windowsHide:true,stdio:['ignore','pipe','pipe']});job.child=child;
    let buffer='',errors='';
    child.stdout.on('data',chunk=>{buffer+=chunk.toString();const lines=buffer.split(/\r?\n/);buffer=lines.pop();for(const line of lines){try{const event=JSON.parse(line);job.progress=event.progress??job.progress;job.message=event.message||job.message;}catch{}}});
    child.stderr.on('data',chunk=>{errors=(errors+chunk).slice(-5000);});
    job.done=new Promise(resolve=>{
      let finished=false;
      const finish=(code,error)=>{if(finished)return;finished=true;clearTimeout(timeout);job.child=null;active=null;job.updated=Date.now();
        const cancelled=fs.existsSync(path.join(job.dir,'cancel'));
        if(code===0){try{job.analysis=JSON.parse(fs.readFileSync(path.join(job.dir,'analysis.json'),'utf8'));if(action==='render')job.report=JSON.parse(fs.readFileSync(path.join(job.dir,'report.json'),'utf8'));job.state=action==='render'?'complete':'ready';job.progress=100;job.message=action==='render'?'修复版本已生成，请试听并检查动作。':'音视频已就绪，可以开始分析。';}catch(e){job.state='error';job.message=e.message;}}
        else{job.state=cancelled?'cancelled':'error';job.message=cancelled?'已取消，原始文件未被修改。':error?.message||errors.trim().split('\n').at(-1)||'处理失败，请检查本机 FFmpeg 与 Python 依赖。';}
        resolve();};
      const timeout=setTimeout(()=>{fs.writeFileSync(path.join(job.dir,'cancel'),'timeout');job.message='任务超时，正在停止…';setTimeout(()=>child.kill(),5000).unref();},15*60e3);timeout.unref();
      child.on('error',error=>finish(1,error));child.on('close',code=>finish(code));
    });
  }
  async function handle(req,res,url){
    if(!url.pathname.startsWith('/api/repair/'))return false;
    cleanup();
    try{
      if(url.pathname==='/api/repair/config'&&req.method==='GET'){json(res,200,{token,maxBytes,maxSeconds:120,retentionHours:2,localDefault:true,optionalCloud:true,providers:repairProviders});return true;}
      const mutation=!['GET','HEAD'].includes(req.method);
      if(mutation){const origin=`http://${req.headers.host}`;if(req.headers.origin!==origin||req.headers['x-stagecue-token']!==token){json(res,403,{error:'请从 StageCue 本机页面发起操作'});return true;}}
      if(await cloud.route(req,res,url))return true;
      if(url.pathname==='/api/repair/jobs'&&req.method==='POST'){
        if(active){json(res,409,{error:'请等待当前处理任务完成'});return true;}
        if(jobs.size>=4){json(res,409,{error:'本机最多保留 4 个片段，请先清除旧片段'});return true;}
        if(Number(req.headers['content-length'])>maxBytes){json(res,413,{error:'视频请小于 200 MB'});return true;}
        const id=randomUUID(),dir=path.join(storageRoot,id);fs.mkdirSync(dir,{recursive:true});
        const job={id,dir,state:'uploading',updated:Date.now(),progress:0,message:'正在接收本机文件'};jobs.set(id,job);active=id;
        let size=0;const file=fs.openSync(path.join(dir,'source.bin'),'wx');
        try{for await(const chunk of req){size+=chunk.length;if(size>maxBytes)throw new Error('视频超过 200 MB 限制');fs.writeSync(file,chunk);}if(size<100)throw new Error('文件为空或无效');}
        catch(error){fs.closeSync(file);active=null;remove(job);throw error;}
        fs.closeSync(file);active=null;launch(job,'prepare');json(res,202,state(job));return true;
      }
      const match=url.pathname.match(/^\/api\/repair\/jobs\/([-a-f0-9]{36})(?:\/(render|cancel|delete))?$/);
      if(match){const job=jobs.get(match[1]);if(!job){json(res,404,{error:'本机片段已过期，请重新选择文件'});return true;}job.updated=Date.now();
        if(req.method==='GET'&&!match[2]){json(res,200,state(job));return true;}
        if(req.method==='POST'&&match[2]==='render'){
          if(!job.analysis||active){json(res,409,{error:'片段尚未准备好，或有任务正在运行'});return true;}
          const data=await readJson(req);if(active){json(res,409,{error:'请等待当前处理任务完成'});return true;}if(!Array.isArray(data.segments)||!Array.isArray(data.poses)||data.poses.length>800||data.segments.length>200)throw new Error('无效的分析结果');
          fs.writeFileSync(path.join(job.dir,'request.json'),JSON.stringify(data));job.report=null;launch(job,'render');json(res,202,state(job));return true;
        }
        if(req.method==='POST'&&['cancel','delete'].includes(match[2])){
          if(['synthesizing','lipsyncing'].includes(job.cloud?.state))throw new Error('云端请求已提交，请等待完成再清除；关闭页面不会取消外部计费。');
          if(job.child){fs.writeFileSync(path.join(job.dir,'cancel'),'user');job.message='正在停止本机处理…';await job.done;}
          if(match[2]==='delete'){remove(job);json(res,200,{deleted:true});}else json(res,200,state(job));return true;
        }
      }
      const media=url.pathname.match(/^\/api\/repair\/files\/([-a-f0-9]{36})\/(original\.mp4|analysis\.wav|result\.mp4|result\.wav|report\.json|cloud-preview\.wav|cloud-result\.mp4|cloud-report\.json)$/);
      if(media&&['GET','HEAD'].includes(req.method)){
        const job=jobs.get(media[1]);if(!job){json(res,404,{error:'片段已过期'});return true;}
        if(media[2].startsWith('cloud-')&&!(media[2]==='cloud-preview.wav'?['preview','lipsyncing','complete'].includes(job.cloud?.state):job.cloud?.state==='complete')){json(res,404,{error:'云端版本尚未就绪'});return true;}
        const file=path.join(job.dir,media[2]);if(!fs.existsSync(file)){json(res,404,{error:'文件尚未生成'});return true;}
        const stat=fs.statSync(file),type=media[2].endsWith('.mp4')?'video/mp4':media[2].endsWith('.wav')?'audio/wav':'application/json';
        let start=0,end=stat.size-1,code=200;const range=req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
        if(range){start=Number(range[1]);end=range[2]?Math.min(Number(range[2]),end):end;if(start>end||start>=stat.size){res.writeHead(416,{'Content-Range':`bytes */${stat.size}`}).end();return true;}code=206;}
        res.writeHead(code,{...headers,'Content-Type':type,'Accept-Ranges':'bytes','Cache-Control':'no-store','Content-Length':end-start+1,...(code===206?{'Content-Range':`bytes ${start}-${end}/${stat.size}`}:{})});
        if(req.method==='HEAD'){res.end();return true;}const stream=fs.createReadStream(file,{start,end});stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());stream.pipe(res);return true;
      }
      json(res,404,{error:'未找到修复操作'});return true;
    }catch(error){json(res,400,{error:error.message});return true;}
  }
  handle.close=()=>{clearInterval(cleanupTimer);for(const job of jobs.values())if(job.child)fs.writeFileSync(path.join(job.dir,'cancel'),'server closed');};
  return handle;
}
