import {setupCloud} from './cloud-ui.mjs';
import {countUnits} from './core.mjs';
import {timedIssues,parseInstructions} from './coaching.mjs';
import {buildRepairRequest,generationRequest} from './repair-provider.mjs';
const $=id=>document.getElementById(id),clock=t=>`${String(Math.floor(t/60)).padStart(2,'0')}:${String(Math.floor(t%60)).padStart(2,'0')}`;
let config,job=null,recordStream=null,recorder=null,recordTimer=null,recordStart=0,recordChunks=[],busy=false,epoch=0,worker=null,poseModel=null,poseFrames=[],texts=[],analysed=false,report=null,abortController=null,recordCancel=false,rejectWorker=null;
let words=[],candidates=[],cuts=[],instructionDraft=null,acceptedInstructions='',pendingInstructions=[];
const cloudUI=setupCloud({api,getJob:()=>job,isBusy:()=>busy,lock});
const notice=text=>{$('repairNotice').textContent=text;$('repairNotice').hidden=!text;};
const savedJobKey='stagecue.repairJob';
function rememberJob(name){try{sessionStorage.setItem(savedJobKey,JSON.stringify({id:job.id,name}));}catch{}}
function forgetJob(){try{sessionStorage.removeItem(savedJobKey);}catch{}}
function showSource(name){$('original').src=job.files.original;$('original').muted=false;$('original').controls=true;$('sourceEmpty').hidden=true;$('sourceName').textContent=`${name} · 本机副本闲置 2 小时后过期`;$('sourceDuration').textContent=`${clock(job.analysis.duration)} · ${job.analysis.width} × ${job.analysis.height}`;}
function showOutput(){
  report=job.report;$('result').src=`${job.files.result}?v=${Date.now()}`;$('resultEmpty').hidden=true;$('resultDuration').textContent=`${clock(report.outputDuration)} · 音画时长差 ${report.durationDifferenceMs} ms`;
  $('repairOutput').hidden=false;$('progressWrap').hidden=true;
  const motionSummary=report.options?.motion===false?'按你的设置保留原姿态。':report.video?.warpedFrames>0?`已对 ${report.video.warpedFrames} 帧应用轻度姿态形变，请检查背景和面部。`:report.motionTracked||report.motionApplied?'未发现达到调整阈值的动作，保留原姿态。':'肩髋可靠姿态不足，跳过动作修复。';
  $('repairReport').textContent=`原片 ${report.originalDuration.toFixed(2)} 秒 → 修复版本 ${report.outputDuration.toFixed(2)} 秒。${motionSummary} ${report.toneAppliedSegments?`${report.toneAppliedSegments} 段加入实验性语调轮廓。`:'保留原始语调。'}`;
  $('repairReport').textContent+=` 同步剪除 ${report.cuts?.length||0} 段，共 ${(report.removedSourceSeconds||0).toFixed(2)} 秒。${report.revision?.unhandled?.length?`另有 ${report.revision.unhandled.length} 条意见待处理，未应用到本版。`:''}`;
  const paced=new Set(report.timeMap.filter(p=>p.kind==='speech'&&Math.abs(p.tempo-1)>.001).map(p=>p.id)).size;
  $('repairReport').textContent+=` ${paced} 段语速已调整。${report.audioLevel?`恒定音量增益 ${report.audioLevel.gainDb.toFixed(1)} dB。`:''}${report.analysisMethod?.recognizer?`转写模型：${report.analysisMethod.recognizer}；识别文字仍需核对。`:''}`;
  if(report.denoise)$('repairReport').textContent+=` 已应用 ${report.denoise.model} 降噪；保留原时长，可能仍有背景人声。`;
  if(report.revision?.instructions===acceptedInstructions)for(const item of $('instructionPlan').querySelectorAll('li:not(.pending-edit)'))item.textContent=item.textContent.replace(/^将应用：/,'本版已应用：');
  for(const [id,url] of [['downloadVideo',job.files.result],['downloadAudio',job.files.resultAudio],['downloadReport',job.files.report]])$(id).href=url;
}
function lock(value){busy=value;$('sourceFile').disabled=value;$('record').disabled=value;$('sampleClip').disabled=value;$('analyze').disabled=value||!job?.analysis;$('renderRepair').disabled=value||!analysed;$('repairLanguage').disabled=value;$('clearClip').disabled=value||!job;$('segments').setAttribute('aria-busy',String(value));for(const element of document.querySelectorAll('#segments input, #segments textarea, #segments button, #repairTarget, #fixPace, #fixPauses, #fixLevel, #fixNoise, #fixTone, #fixMotion, #editInstructions, #repairIssues button, #cutList button, #cutStart, #cutEnd, #markCutStart, #markCutEnd'))element.disabled=value;$('addCut').disabled=value||!analysed;$('planInstructions').disabled=value||!analysed;$('applyInstructions').disabled=value||!analysed||!instructionDraft?.applied.length;cloudUI.sync();}
function progress(value,text){$('progressWrap').hidden=false;$('progressFill').style.width=`${Math.max(0,Math.min(100,value))}%`;$('progressText').textContent=text;}
async function api(path,method='GET',body){const headers=method==='GET'?{}:{'x-stagecue-token':config.token};if(body&&!(body instanceof Blob)){headers['Content-Type']='application/json';body=JSON.stringify(body);}const response=await fetch(path,{method,headers,body,signal:abortController?.signal});const data=await response.json();if(!response.ok)throw new Error(data.error||'本机处理失败');return data;}
async function poll(id,mine,stage){while(mine===epoch){const state=await api(`/api/repair/jobs/${id}`);job=state;progress(state.progress,state.message);if(['ready','complete'].includes(state.state))return state;if(['error','cancelled'].includes(state.state))throw new Error(state.message);await new Promise(resolve=>setTimeout(resolve,500));}throw new DOMException('已取消','AbortError');}
function clearOutput(){report=null;$('repairOutput').hidden=true;$('result').pause();$('result').removeAttribute('src');$('result').load();$('resultEmpty').hidden=false;$('resultDuration').textContent='先分析，再生成';}
function resetAnalysis(){poseFrames=[];texts=[];words=[];candidates=[];cuts=[];instructionDraft=null;acceptedInstructions='';pendingInstructions=[];analysed=false;$('segments').replaceChildren();$('analysisEmpty').hidden=false;$('poseSummary').textContent='';$('repairIssues').replaceChildren();$('cutList').replaceChildren();$('instructionPlan').textContent='分析后，可用补充意见生成修改清单。';clearOutput();}
async function upload(blob,name){
  if(blob.size>config.maxBytes)throw new Error('视频超过 200 MB，请先选取较短片段。');
  const mine=++epoch;abortController=new AbortController();lock(true);resetAnalysis();notice('');
  try{
    progress(0,'将片段交给本机处理程序…');job=await api('/api/repair/jobs','POST',blob);rememberJob(name);await poll(job.id,mine,'prepare');if(mine!==epoch)return;
    showSource(name);
    $('progressWrap').hidden=true;
  }finally{if(mine===epoch)lock(false);}
  if(mine===epoch&&$('autoAnalyze').checked)await analyze();
}
function stopTracks(){recordStream?.getTracks().forEach(track=>track.stop());recordStream=null;$('original').srcObject=null;clearInterval(recordTimer);recordTimer=null;$('recordingClock').hidden=true;$('endRecording').hidden=true;}
async function beginRecording(){
  if(busy)return;const mine=++epoch;recordCancel=false;lock(true);notice('');clearOutput();
  try{
    recordStream=await navigator.mediaDevices.getUserMedia({video:{width:{ideal:960},height:{ideal:540},frameRate:{ideal:25,max:30}},audio:{channelCount:1,echoCancellation:true,noiseSuppression:true}});
    if(mine!==epoch){stopTracks();return;}
    $('original').srcObject=recordStream;$('original').muted=true;$('original').controls=false;$('sourceEmpty').hidden=true;await $('original').play();
    const mime=['video/webm;codecs=vp8,opus','video/webm','video/mp4'].find(x=>MediaRecorder.isTypeSupported(x));
    recorder=new MediaRecorder(recordStream,mime?{mimeType:mime,videoBitsPerSecond:1600000}:{});recordChunks=[];
    recorder.ondataavailable=event=>{if(event.data.size)recordChunks.push(event.data);};
    recorder.onerror=event=>{recordCancel=true;notice(event.error?.message||'录制中断');if(recorder?.state==='recording')recorder.stop();else{stopTracks();lock(false);}};
    recorder.onstop=async()=>{const blob=new Blob(recordChunks,{type:recorder.mimeType});recordChunks=[];recorder=null;stopTracks();lock(false);if(recordCancel)return;try{await upload(blob,'本机录制片段');}catch(error){notice(error.message);lock(false);}};
    recordStream.getTracks().forEach(track=>track.addEventListener('ended',()=>{if(recorder?.state==='recording')recorder.stop();},{once:true}));
    recorder.start(500);recordStart=performance.now();$('recordingClock').hidden=false;$('endRecording').hidden=false;$('sourceName').textContent='正在录制，声音和画面采用同一次采集。结束后开始本机处理。';
    recordTimer=setInterval(()=>{const seconds=(performance.now()-recordStart)/1000;$('recordingClock').textContent=clock(seconds);if(seconds>=120&&recorder?.state==='recording')recorder.stop();},200);
  }catch(error){stopTracks();lock(false);notice(error.name==='NotAllowedError'?'请允许摄像头和麦克风权限，然后重试。':error.message);}
}
function workerRequest(message,type){return new Promise((resolve,reject)=>{const current=worker;let settled=false;const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timeout);current.onmessage=null;current.onerror=null;if(rejectWorker===cancelRequest)rejectWorker=null;error?reject(error):resolve(value);};const cancelRequest=error=>finish(error);rejectWorker=cancelRequest;const timeout=setTimeout(()=>{current.terminate();finish(new Error('本地语音识别超时，可取消后重试。'));},120000);current.onmessage=({data})=>{if(data.type===type)finish(null,data);if(data.type==='error')finish(new Error(data.error));};current.onerror=e=>finish(new Error(e.message));current.postMessage(message,message.audio?[message.audio]:[]);});}
async function seek(video,time){if(Math.abs(video.currentTime-time)<.005&&video.readyState>=2)return;await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{cleanup();reject(new Error('视频定位超时'));},10000);const cleanup=()=>{clearTimeout(timer);video.removeEventListener('seeked',done);video.removeEventListener('error',fail);};const done=()=>{cleanup();resolve();};const fail=()=>{cleanup();reject(new Error('视频解码失败'));};video.addEventListener('seeked',done);video.addEventListener('error',fail);video.currentTime=time;});}
async function analyze(){
  if(!job?.analysis||busy)return;const mine=++epoch;abortController=new AbortController();lock(true);notice('');resetAnalysis();
  const language=$('repairLanguage').value;let ownedWorker=null,ownedModel=null;
  try{
    let result;
    const enhanced=job.analysis.speechRecognition;
    if(enhanced?.words?.length && enhanced.language===({english:'en',chinese:'zh'}[language])){
      result={text:enhanced.utterances.map(s=>s.text).join(' '),chunks:enhanced.words};
      progress(45,`使用本机增强转写：${enhanced.model}，共 ${enhanced.words.length} 个词级时间戳…`);
    }else{
    progress(1,'载入本地语音模型…');ownedWorker=worker=new Worker('/speech-worker.mjs',{type:'module'});await workerRequest({type:'init',id:0},'ready');if(mine!==epoch)return;
    const response=await fetch(job.files.audio,{signal:abortController.signal});const context=new AudioContext({sampleRate:16000});let pcm;
    try{const decoded=await context.decodeAudioData(await response.arrayBuffer());pcm=decoded.getChannelData(0).slice();}finally{await context.close();}
    progress(15,'结合完整语境识别，并将每个词对齐到时间轴…');
    result=await workerRequest({type:'transcribe',id:1,language,timestamps:true,audio:pcm.buffer},'result');if(mine!==epoch)return;
    }
    const speech=job.analysis.spans.filter(s=>s.kind==='speech');texts=job.analysis.spans.map(s=>({id:s.id,text:'',include:true}));
    if(result.text&&!result.chunks.length)throw new Error('模型没有返回词级时间戳，暂时无法可靠分配逐段语速。');
    words=result.chunks;candidates=timedIssues(words,language);
    for(const word of result.chunks){
      const a=word.timestamp?.[0],b=word.timestamp?.[1];if(!Number.isFinite(a))continue;
      const mid=Number.isFinite(b)?(a+b)/2:a;
      let span=speech.find(s=>mid>=s.start&&mid<s.end);
      if(!span){span=[...speech].sort((x,y)=>Math.min(Math.abs(mid-x.start),Math.abs(mid-x.end))-Math.min(Math.abs(mid-y.start),Math.abs(mid-y.end)))[0];if(!span||Math.min(Math.abs(mid-span.start),Math.abs(mid-span.end))>.3)continue;}
      const item=texts.find(x=>x.id===span.id);item.text+=(language==='english'&&item.text?' ':'')+word.text.trim();
    }
    if(enhanced?.language===({english:'en',chinese:'zh'}[language]))for(const span of speech)texts.find(x=>x.id===span.id).text=span.transcript||'';
    worker?.terminate();worker=null;
    progress(52,'载入本地姿态模型…');const {FilesetResolver,PoseLandmarker}=await import('/vendor/vision.mjs');
    const files=await FilesetResolver.forVisionTasks('/vendor/mediapipe');
    ownedModel=await PoseLandmarker.createFromOptions(files,{baseOptions:{modelAssetPath:'/models/pose_landmarker_lite.task',delegate:'CPU'},runningMode:'VIDEO',numPoses:1,minPoseDetectionConfidence:.6,minPosePresenceConfidence:.6});
    if(mine!==epoch){ownedModel.close();ownedModel=null;return;}poseModel=ownedModel;
    const video=$('original');video.pause();video.muted=true;video.controls=false;
    for(let t=0;t<job.analysis.duration-.04;t+=.2){
      if(mine!==epoch)return;await seek(video,t);const result=poseModel.detectForVideo(video,Math.round(t*1000)+1);
      if(result.landmarks[0])poseFrames.push({time:t,points:result.landmarks[0].map(p=>[p.x,p.y,p.visibility??0])});
      if(Math.round(t*5)%10===0)progress(55+40*t/job.analysis.duration,`检查姿态 ${clock(t)} / ${clock(job.analysis.duration)}…`);
      // seek() already yields to browser events; a timer here is throttled in background tabs.
    }
    poseModel.close();poseModel=null;ownedModel=null;video.controls=true;video.muted=false;await seek(video,0);
    if(mine!==epoch)return;analysed=true;showSegments();showIssues();$('progressWrap').hidden=true;
    const usable=poseFrames.filter(frame=>[11,12,23,24].every(i=>frame.points[i][2]>=.65)).length;
    $('poseSummary').textContent=`${enhanced?.words?.length?`本机 ${enhanced.model} 转写；低可信度片段保持原速。`:'增强转写不可用：停顿候选不自动收紧，未核实文字保持原速。'}识别到 ${poseFrames.length} 个姿态采样，其中 ${usable} 个肩髋清晰。姿态不足时跳过动作调整。`;
  }finally{ownedWorker?.terminate();if(worker===ownedWorker)worker=null;if(poseModel===ownedModel){poseModel?.close();poseModel=null;}if(mine===epoch){$('original').controls=true;$('original').muted=false;lock(false);}}
}
function addCut(start,end,reason,id=`manual-${Date.now()}`){
  if(!Number.isFinite(start)||!Number.isFinite(end)||start<0||end>job.analysis.duration||end-start<.08)throw new Error('请输入原片内的有效秒数，至少保留 0.08 秒剪除范围。');
  if(cuts.length>=100)throw new Error('最多支持 100 段剪除。');
  if(cuts.some(c=>start<c.end&&end>c.start))throw new Error('这段与已有剪除范围重叠，请先撤销重叠项。');
  if(cuts.reduce((n,c)=>n+c.end-c.start,0)+end-start>job.analysis.duration-.25)throw new Error('请至少保留 0.25 秒内容。');
  cuts.push({id,start,end,reason});cuts.sort((a,b)=>a.start-b.start);clearOutput();showCuts();showIssues();
}
function showCuts(){
  $('cutList').replaceChildren();
  for(const cut of cuts){const li=document.createElement('li'),label=document.createElement('span'),undo=document.createElement('button');label.textContent=`${cut.start.toFixed(2)}–${cut.end.toFixed(2)} 秒 · ${cut.reason}`;undo.className='text-button';undo.textContent='撤销剪除';undo.onclick=()=>{cuts=cuts.filter(c=>c.id!==cut.id);clearOutput();showCuts();showIssues();};li.append(label,undo);$('cutList').append(li);}
}
function showIssues(){
  $('repairIssues').replaceChildren();
  if(!candidates.length){const p=document.createElement('p');p.className='small-muted';p.textContent='转写中没有检测到重复、犹豫或自我纠正候选。可能存在漏检，可在下方手动补充。';$('repairIssues').append(p);return;}
  for(const issue of candidates){
    const card=document.createElement('article');card.className=`issue-item${cuts.some(c=>c.id===issue.id)?' selected':''}${issue.dismissed?' dismissed':''}`;
    const title=document.createElement('strong');title.textContent=`「${issue.quote}」 · ${issue.message}`;
    const note=document.createElement('p');note.textContent=issue.cuttable?`${issue.sourceStart.toFixed(2)}–${issue.sourceEnd.toFixed(2)} 秒；词级边界仍需试听核对。`:'此候选不适合直接自动剪除，可回听后手动填写范围。';
    const buttons=document.createElement('div');buttons.className='feedback';
    if(Number.isFinite(issue.sourceStart)){const listen=document.createElement('button');listen.textContent='回听上下文';listen.onclick=()=>{$('result').pause();$('original').currentTime=Math.max(0,issue.sourceStart-1);$('original').play().catch(()=>{});};buttons.append(listen);}
    if(issue.cuttable&&!cuts.some(c=>c.id===issue.id)&&!issue.dismissed){const cut=document.createElement('button');cut.textContent='确认剪除音画';cut.onclick=()=>{try{addCut(issue.sourceStart,issue.sourceEnd,`用户确认：${issue.quote}`,issue.id);}catch(error){notice(error.message);}};buttons.append(cut);}
    const ignore=document.createElement('button');ignore.textContent=issue.dismissed?'重新核对':'这是有意表达';ignore.disabled=cuts.some(c=>c.id===issue.id);ignore.onclick=()=>{issue.dismissed=!issue.dismissed;showIssues();};buttons.append(ignore);card.append(title,note,buttons);$('repairIssues').append(card);
  }
}
function planInstructions(){
  instructionDraft=parseInstructions($('editInstructions').value,options());$('instructionPlan').replaceChildren();
  const list=document.createElement('ul');
  for(const item of instructionDraft.applied){const li=document.createElement('li');li.textContent=`将应用：${item}`;list.append(li);}
  for(const item of instructionDraft.pending){const li=document.createElement('li');li.className='pending-edit';li.textContent=`待处理，未应用：${item}`;list.append(li);}
  if(!list.children.length){$('instructionPlan').textContent='请先填写一条具体修改意见。';}
  else $('instructionPlan').append(list);
  if(instructionDraft.pending.length){
    const draft=instructionDraft;
    const note=document.createElement('p');note.textContent='未识别的要求请拆成短句；换词、配音或新动作需要后续生成服务。';
    const download=document.createElement('button');download.className='text-button';download.textContent='保存待处理意见';download.onclick=()=>{const data=generationRequest({sourceId:job.id,instructions:draft.pending.join('；')});const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='stagecue-pending-edits.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};$('instructionPlan').append(note,download);
  }
  lock(false);
}
async function applyInstructions(){
  if(!instructionDraft||busy)return;
  const ids={targetRate:'repairTarget',pace:'fixPace',pauses:'fixPauses',level:'fixLevel',denoise:'fixNoise',tone:'fixTone',motion:'fixMotion'};
  for(const [key,value] of Object.entries(instructionDraft.changes)){const el=$(ids[key]);if(typeof value==='boolean')el.checked=value;else el.value=value;}
  acceptedInstructions=instructionDraft.input;pendingInstructions=[...instructionDraft.pending];instructionDraft=null;
  await render();
}
function showSegments(){
  $('segments').replaceChildren();$('analysisEmpty').hidden=true;
  for(const span of job.analysis.spans){
    const card=document.createElement('article');card.className=`segment ${span.kind==='pause'?'pause':''}`;const top=document.createElement('div');top.className='segment-top';
    const title=document.createElement('strong');title.textContent=span.kind==='pause'?`${span.pauseReliable?'停顿':'低音量候选（不自动压缩）'} · ${(span.end-span.start).toFixed(1)} 秒`:`片段 ${span.id+1}`;
    const locate=document.createElement('button');locate.textContent=`${clock(span.start)} → ${clock(span.end)}`;locate.onclick=()=>{$('result').pause();$('original').currentTime=span.start;$('original').play().catch(()=>{});};top.append(title,locate);card.append(top);
    if(span.kind==='speech'){
      const item=texts.find(x=>x.id===span.id),field=document.createElement('textarea');field.value=item.text;field.maxLength=2500;field.setAttribute('aria-label',`片段 ${span.id+1} 的识别文字`);
      const meta=document.createElement('p');meta.className='segment-meta';
      const update=()=>{item.text=field.value;const units=countUnits(item.text,$('repairLanguage').value);const rate=Math.round(units*60/(span.end-span.start));const reliable=span.transcriptQuality?.reliable&&item.text.trim()===span.transcript?.trim()&&units>=5&&rate>=60&&rate<=280;meta.textContent=`${units?`转写估计 ${rate} ${$('repairUnit').textContent}`:'转写不足，无法估计语速'} · ${reliable?'可信度检查通过；自动调速最多 ±8%':'文字未核实或转写不足，保持原速'} · ${span.pitch?.rangeSemitones==null?'音高数据不足':`音高变化范围约 ${span.pitch.rangeSemitones} 半音`}`;};field.oninput=()=>{update();clearOutput();};update();
      const label=document.createElement('label'),checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.checked=true;checkbox.onchange=()=>{item.include=checkbox.checked;clearOutput();};label.append(checkbox,document.createTextNode('允许自动调整这一段的语速与语调'));card.append(field,meta,label);const replace=document.createElement('button');replace.className='text-button';replace.textContent='用这句准备换词配音';replace.onclick=()=>{const index=texts.indexOf(item);cloudUI.select(span,item.text,texts[index-1]?.text||'',texts[index+1]?.text||'');};card.append(replace);
    }
    $('segments').append(card);
  }
}
function options(){return{language:$('repairLanguage').value,targetRate:Number($('repairTarget').value),pace:$('fixPace').checked,pauses:$('fixPauses').checked,level:$('fixLevel').checked,denoise:$('fixNoise').checked,tone:$('fixTone').checked,motion:$('fixMotion').checked};}
async function render(){
  if(!analysed||busy)return;const settings=options();if(!Number.isFinite(settings.targetRate)||settings.targetRate<50||settings.targetRate>400)throw new Error('请输入 50–400 之间的目标语速。');
  const mine=++epoch;abortController=new AbortController();lock(true);notice('');clearOutput();$('original').pause();
  try{
    progress(0,'将已确认的调整交给本机处理…');await api(`/api/repair/jobs/${job.id}/render`,'POST',buildRepairRequest({options:settings,segments:texts,poses:poseFrames,cuts,instructions:acceptedInstructions,pending:pendingInstructions}));await poll(job.id,mine,'render');if(mine!==epoch)return;
    showOutput();
    $('result').scrollIntoView({behavior:'smooth',block:'center'});
  }finally{if(mine===epoch)lock(false);}
}
async function cancel(){
  epoch++;abortController?.abort();rejectWorker?.(new DOMException('已取消','AbortError'));worker?.terminate();worker=null;poseModel?.close();poseModel=null;
  if(recorder?.state==='recording'){recordCancel=true;recorder.stop();}stopTracks();
  abortController=null;
  if(job&&['preparing','rendering'].includes(job.state)){try{job=await api(`/api/repair/jobs/${job.id}/cancel`,'POST');}catch(error){notice(error.message);}}
  progress(0,'处理已取消，可重新分析。');$('original').controls=true;$('original').muted=false;lock(false);
}
async function clear(){if(busy)return;if(job)await api(`/api/repair/jobs/${job.id}/delete`,'POST');job=null;forgetJob();resetAnalysis();$('original').pause();$('original').removeAttribute('src');$('original').load();$('sourceEmpty').hidden=false;$('sourceName').textContent='本机片段已清除。';$('sourceDuration').textContent='等待片段';$('progressWrap').hidden=true;lock(false);}
const guarded=fn=>()=>{const before=epoch;return Promise.resolve().then(fn).catch(error=>{if(error.name!=='AbortError'&&epoch<=before+1)notice(error.message);});};
$('sourceFile').onchange=guarded(async()=>{const file=$('sourceFile').files[0];if(file){if(job)await clear();await upload(file,file.name);}$('sourceFile').value='';});
$('record').onclick=guarded(async()=>{if(job)await clear();await beginRecording();});$('endRecording').onclick=()=>{if(recorder?.state==='recording')recorder.stop();};
$('sampleClip').onclick=guarded(async()=>{if(job)await clear();const response=await fetch('/fixtures/mit-ana-bell.mp4');if(!response.ok)throw new Error('演示样本未安装，请选择自己的短视频。');$('repairLanguage').value='english';$('repairTarget').value=140;$('repairUnit').textContent='词 / 分钟';await upload(await response.blob(),'MIT OCW · Ana Bell 演讲片段（CC BY-NC-SA 4.0）');});
$('analyze').onclick=guarded(analyze);$('renderRepair').onclick=guarded(render);$('cancelTask').onclick=guarded(cancel);$('clearClip').onclick=guarded(clear);
$('addCut').onclick=guarded(()=>addCut(Number($('cutStart').value),Number($('cutEnd').value),'用户手动选定片段'));
$('markCutStart').onclick=()=>{$('cutStart').value=$('original').currentTime.toFixed(2);};$('markCutEnd').onclick=()=>{$('cutEnd').value=$('original').currentTime.toFixed(2);};
$('planInstructions').onclick=planInstructions;$('applyInstructions').onclick=guarded(applyInstructions);
$('editInstructions').oninput=()=>{instructionDraft=null;$('applyInstructions').disabled=true;$('instructionPlan').textContent='意见已变更，请重新整理修改清单。';};
$('repairLanguage').onchange=()=>{const zh=$('repairLanguage').value==='chinese';$('repairTarget').value=zh?220:140;$('repairUnit').textContent=zh?'字 / 分钟':'词 / 分钟';resetAnalysis();lock(false);};
for(const id of ['fixPace','fixPauses','fixLevel','fixNoise','fixTone','fixMotion','repairTarget'])$(id).addEventListener('change',()=>{clearOutput();instructionDraft=null;acceptedInstructions='';pendingInstructions=[];$('applyInstructions').disabled=true;$('instructionPlan').textContent='参数已变更，可重新整理补充意见。';});
$('original').addEventListener('play',()=>$('result').pause());$('result').addEventListener('play',()=>$('original').pause());
$('locateOriginal').onclick=()=>{if(!report)return;const t=$('result').currentTime;const item=report.timeMap.find(x=>t>=x.outputStart&&t<x.outputEnd)||report.timeMap.at(-1);$('result').pause();$('original').pause();$('original').currentTime=item.start+(t-item.outputStart)*(item.end-item.start)/(item.outputEnd-item.outputStart);$('original').scrollIntoView({behavior:'smooth',block:'center'});};
document.addEventListener('visibilitychange',()=>{if(document.hidden&&recorder?.state==='recording'){notice('页面进入后台，录制已结束。');recorder.stop();}});
addEventListener('pagehide',()=>{recordCancel=true;if(recorder?.state==='recording')recorder.stop();stopTracks();worker?.terminate();poseModel?.close();});
async function initialize(){
  lock(true);
  try{config=await api('/api/repair/config');await cloudUI.refresh();}catch(error){notice(error.message);return;}
  try{
    const saved=JSON.parse(sessionStorage.getItem(savedJobKey)||'null');
    if(saved?.id&&/^[-a-f0-9]{36}$/.test(saved.id)){
      job=await api(`/api/repair/jobs/${saved.id}`);
      if(['preparing','rendering'].includes(job.state)){const mine=++epoch;await poll(job.id,mine,'resume');}
      if(job.analysis){showSource(saved.name||'上次的本机片段');cloudUI.sync();await cloudUI.restore();}
      if(job.state==='complete'&&job.report)showOutput();
      else $('progressWrap').hidden=true;
      if(['error','cancelled'].includes(job.state))notice(job.message);
    }
  }catch(error){if(!job){forgetJob();notice('上次的片段已过期，或本机服务已重启，请重新选择。');}else notice(error.message);}
  lock(false);
}
initialize();
