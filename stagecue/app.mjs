import {PaceTracker,PoseTracker,CuePolicy,poseFeatures,clamp} from './core.mjs';
import {PoseInput,AudioInput,deviceError} from './sensors.mjs';
import {HeadCoach,ScriptGuide,speechIssues,renderMarkedText} from './coaching.mjs';
import {FaceInput} from './face-input.mjs';
import {BrowserSpeech} from './browser-speech.mjs';
const $=id=>document.getElementById(id);
const format=t=>`${String(Math.floor(Math.max(0,t)/60)).padStart(2,'0')}:${String(Math.floor(Math.max(0,t)%60)).padStart(2,'0')}`;
let phase='idle',generation=0,startTime=null,endTime=0,startedAt=null,pace=new PaceTracker(),pose=new PoseTracker(),policy=new CuePolicy();
let poseState=null,poseAt=0,voiceActive=false,cues=[],currentCue=null,muted=false,settingsHistory=[],metricHistory=[],lastMetricAt=-1,finalizing=null;
let deviceStates={camera:'off',audio:'off'},lateResultWarning=false;
let head=new HeadCoach(),headState=null,reference=new ScriptGuide(),issues=[],voiceWindows=[],lastPoints=null,faceState={status:'off'},faceFailed=false;
let browserMode=false,confirmIssue=null,partialRow=null,partialSegment=null,committedEnd=0;
const demoScript=`Hello everyone. Today I want to share a simple idea: good technology should help people feel more confident.
Imagine you are preparing for a short presentation. You know your topic, but you sometimes speak too quickly or repeat a word.
Our tool gives you gentle feedback while you practice. It shows live captions, highlights possible mistakes, and reminds you to stand naturally.
After recording, you can review each suggestion and choose what to change. The goal is not a perfect performance. The goal is to help you express your own ideas clearly.
Thank you for listening.`;
function clearPartial(){partialRow?.remove();partialRow=null;partialSegment=null;if($('liveCaption').classList.contains('provisional')){$('liveCaption').replaceChildren();$('liveCaption').hidden=true;}$('liveCaption').classList.remove('provisional');}
function showPartial(segment){
  if(!segment){clearPartial();return;}
  if(!['starting','active'].includes(phase)||segment.start<committedEnd-.001||!segment.text?.trim())return;
  partialSegment=segment;
  const found=settings().voice?[...speechIssues(segment.text,settings().language),...reference.preview(segment.text)]:[];
  if(!partialRow){partialRow=document.createElement('div');partialRow.className='transcript-line provisional';partialRow.append(document.createElement('time'),document.createElement('p'));$('transcript').append(partialRow);}
  partialRow.firstChild.textContent=`${format(segment.start)} · 临时`;
  const inspect=issue=>{ $('issueDetail').textContent=`临时识别「${issue.quote}」：${issue.message}。整句确认后可标记为有意表达。`;$('markIntentional').hidden=true;confirmIssue=null;$('issueDialog').showModal();};
  renderMarkedText(partialRow.lastChild,segment.text,found,inspect);
  $('liveCaption').dataset.segment=String(segment.start);$('liveCaption').classList.add('provisional');
  renderMarkedText($('liveCaption'),segment.text,found,inspect);$('liveCaption').hidden=false;
  $('transcriptEmpty').hidden=true;$('transcript').scrollTop=$('transcript').scrollHeight;
}
const face=new FaceInput($('cameraVideo'),state=>{faceState=state;if(state.status==='error')faceFailed=true;});
const now=()=>startTime===null?0:['finished','finishing'].includes(phase)?endTime:(performance.now()-startTime)/1000;
const announce=message=>{$('notice').textContent=message;$('notice').hidden=!message;};
function settings(){return{captionProvider:$('captionProvider').value,language:$('language').value,unit:$('language').value==='chinese'?'字/分':'词/分',minRate:Number($('minRate').value),maxRate:Number($('maxRate').value),duration:Number($('duration').value),cooldown:Number($('cooldown').value),pace:$('goalPace').checked,posture:$('goalPose').checked,timer:$('goalTime').checked,voice:$('goalVoice').checked,head:$('goalHead').checked,smile:$('goalSmile').checked,hasScript:!!$('referenceScript').value.trim()};}
function markReady(){if(startTime===null){startTime=performance.now();startedAt=new Date().toISOString();}if(phase==='starting')$('sessionState').textContent='设备连接中 · 已开始计时';}
function status(kind,state,text){
  deviceStates[kind]=state;const el=$(kind==='camera'?'cameraStatus':'audioStatus');el.textContent=text;el.classList.toggle('error',state==='error');
  if(state==='error')announce(text);
  if(kind==='audio'&&state==='error'&&browserMode&&!audio.active)browserSpeech.cancel();
  if(kind==='audio'&&browserMode){$('asrBadge').textContent=state==='error'?'在线语音暂不可用':'浏览器流式 · 在线语音服务';return;}
  if(kind==='audio')$('asrBadge').textContent=state==='transcribing'?'增量识别 · 临时文字可能修订':state==='active'?'约 1.2 秒采样 · 延迟取决于本机推理':state==='error'?'语音检测已暂停':'本机识别';
}
const camera=new PoseInput($('cameraVideo'),{now,onReady:markReady,onStatus:(s,t)=>status('camera',s,t),onFrame:(points,t,aspect)=>{
  poseState=pose.update(poseFeatures(points,aspect),t);poseAt=t;headState=head.update(points,t,aspect);lastPoints=points;drawPose(points);drawOverlays();
}});
const audio=new AudioInput({now,onReady:markReady,onStatus:(s,t)=>status('audio',s,t),onLevel:({rms,voiceActive:speaking})=>{
  voiceActive=speaking;const amount=clamp(rms*15,0,1);$('micLamp').style.background=audio.active?'#6a974d':'#9aaa9f';
  [...$('levelBars').children].forEach((bar,i)=>{bar.style.height=`${4+amount*(9+Math.sin(i*1.9)*6)}px`;bar.style.background=amount>.05?'#6b914d':'#b5c5ae';});
},onPartial:showPartial,onResult:segment=>{
  if(segment.acoustics&&segment.valid!==false){voiceWindows.push({...segment.acoustics,start:segment.start,end:segment.end});voiceWindows=voiceWindows.slice(-3);}
  if(!browserMode)acceptSegment(segment);
}});
const browserSpeech=new BrowserSpeech({now,onPartial:showPartial,onResult:acceptSegment,onStatus:(s,t)=>status('audio',s,t)});
function acceptSegment(segment){
  if(!['starting','active','finishing'].includes(phase))return;
  committedEnd=Math.max(committedEnd,segment.end);
  const newerPartial=partialSegment?.start>=segment.end-.001?partialSegment:null;
  if(!newerPartial)clearPartial();
  if(pace.add(segment)){
    if(segment.valid===false){lateResultWarning=true;announce('语音识别暂时跟不上收音。已跳过过期片段；数据不足时不会给出语速提醒。');}
    if(segment.text){
      const line=document.createElement('div');line.className='transcript-line';const time=document.createElement('time');time.textContent=format(segment.start);const text=document.createElement('p');
      const found=settings().voice?[...speechIssues(segment.text,settings().language),...reference.compare(segment.text)].map(x=>({...x,time:segment.start,endTime:segment.end,feedback:null})):[];
      issues.push(...found);
      const onSelect=issue=>{
        $('markIntentional').hidden=false;
        $('issueDetail').textContent=`${format(issue.time)}「${issue.quote}」：${issue.message}。这是一条待核对的提示。`;
        $('markIntentional').textContent=issue.feedback?'恢复待核对':'这是有意表达';
        confirmIssue=()=>{issue.feedback=issue.feedback===null?'intentional':null;renderMarkedText(text,segment.text,found,onSelect);if($('liveCaption').dataset.segment===String(segment.start))renderMarkedText($('liveCaption'),segment.text,found,onSelect);};
        $('issueDialog').showModal();
      };
      renderMarkedText(text,segment.text,found,onSelect);
      $('liveCaption').dataset.segment=String(segment.start);
      renderMarkedText($('liveCaption'),segment.text,found,onSelect);$('liveCaption').hidden=false;
      line.append(time,text);$('transcript').insertBefore(line,partialRow);$('transcriptEmpty').hidden=true;$('transcript').scrollTop=$('transcript').scrollHeight;
      if(newerPartial)showPartial(newerPartial);
    }
  }
}

function drawPose(points){
  const canvas=$('skeleton'),rect=canvas.getBoundingClientRect(),dpr=devicePixelRatio||1;
  if(canvas.width!==Math.round(rect.width*dpr)||canvas.height!==Math.round(rect.height*dpr)){canvas.width=Math.round(rect.width*dpr);canvas.height=Math.round(rect.height*dpr);}
  const ctx=canvas.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,rect.width,rect.height);
  if(!points||!visualEnabled()||!settings().posture||!poseState?.sway)return;
  const video=$('cameraVideo'),ratio=Math.min(rect.width/(video.videoWidth||640),rect.height/(video.videoHeight||480));
  const w=(video.videoWidth||640)*ratio,h=(video.videoHeight||480)*ratio,ox=(rect.width-w)/2,oy=(rect.height-h)/2;
  const good=p=>p&&(p.visibility??0)>.65;ctx.strokeStyle='#c6e9a5';ctx.fillStyle='#e0f7be';ctx.lineWidth=2;
  for(const [a,b] of [[11,12],[11,13],[13,15],[12,14],[14,16],[11,23],[12,24],[23,24],[23,25],[24,26],[25,27],[26,28]]){
    if(!good(points[a])||!good(points[b]))continue;ctx.beginPath();ctx.moveTo(ox+points[a].x*w,oy+points[a].y*h);ctx.lineTo(ox+points[b].x*w,oy+points[b].y*h);ctx.stroke();
  }
  for(const i of [11,12,13,14,15,16,23,24,25,26,27,28])if(good(points[i])){ctx.beginPath();ctx.arc(ox+points[i].x*w,oy+points[i].y*h,3,0,2*Math.PI);ctx.fill();}
}

function visualEnabled(){return phase==='active'&&!muted&&now()>=policy.snoozedUntil&&camera.active&&now()-poseAt<1;}
function drawOverlays(){
  const s=settings(),visible=visualEnabled(),headNeeded=visible&&s.head&&headState?.tilted;
  const bodyNeeded=visible&&s.posture&&poseState?.calibrated&&(poseState.sway||poseState.lean>12);
  const smileNeeded=visible&&s.smile&&faceState.status==='active'&&performance.now()-faceState.at<1000&&faceState.remind&&headState;
  $('headCue').hidden=!headNeeded;$('idealPose').hidden=!bodyNeeded;$('smileCue').hidden=!smileNeeded;
  if(!lastPoints)return;
  const rect=$('skeleton').getBoundingClientRect(),video=$('cameraVideo'),ratio=Math.min(rect.width/(video.videoWidth||640),rect.height/(video.videoHeight||480));
  const w=(video.videoWidth||640)*ratio,h=(video.videoHeight||480)*ratio,ox=(rect.width-w)/2,oy=(rect.height-h)/2;
  const place=(id,x,y)=>{const el=$(id);el.style.left=`${Math.max(95,Math.min(rect.width-95,ox+(1-x)*w))}px`;el.style.top=`${Math.max(80,Math.min(rect.height-65,oy+y*h))}px`;};
  if(headState){place('headCue',headState.x,headState.y-.08);place('smileCue',headState.x,headState.y+.15);}
  const shoulders=[lastPoints[11],lastPoints[12]];
  if(shoulders.every(Boolean)){const x=(shoulders[0].x+shoulders[1].x)/2,y=(shoulders[0].y+shoulders[1].y)/2;place('idealPose',x,y-.14);}
}

function voiceFeedback(p,t,s){
  const a=voiceWindows.at(-1),fresh=a&&t-a.end<=15,extra=[];
  $('paceAdvice').textContent=!p.reliable?'等待有效片段':p.rate>s.maxRate?'Slow down · 稍慢一点':p.rate<s.minRate?'Speed up · 稍快一点':'节奏在目标内';
  $('paceEvidence').textContent=p.reliable?`约 ${p.rate} ${s.unit}；目标 ${s.minRate}–${s.maxRate}。`:'已确认字幕分段更新，数据不足时不判断。';
  const flat=fresh&&voiceWindows.length>=2&&voiceWindows.slice(-2).every(v=>v.rangeSemitones!==null&&v.rangeSemitones<2&&v.voicedFrames>=12);
  $('toneAdvice').textContent=!s.voice?'本轮关闭':!fresh||a.rangeSemitones===null?'等待音高信号':flat?'试着强调关键词':'正在观察语调变化';
  $('toneEvidence').textContent=fresh&&a.rangeSemitones!==null?`最近片段音高变化约 ${a.rangeSemitones.toFixed(1)} 半音。${flat?'连续两段变化较少。':'不判断情绪或表达好坏。'}`:'需要足够清晰的人声；不会把安静当作语调问题。';
  const recent=issues.filter(i=>t-i.endTime<=25&&!i.feedback);
  $('flowAdvice').textContent=!s.voice?'本轮关闭':recent.length?`${recent.length} 处待核对`:'没有新的疑似口误';
  $('flowEvidence').textContent=recent.length?'查看下方红字；点击可标记有意表达。':'基于已识别文字，未识别出的半截音节可能漏检。';
  if(s.voice&&flat)extra.push({id:'flat',type:'voice',priority:1,title:'试着给关键词一点重音',evidence:'连续两个片段音高变化较少；若是有意平稳表达，可以忽略。'});
  if(s.voice&&recent.length)extra.push({id:'fluency',type:'voice',priority:1,title:'下一句，给自己一个短停顿',evidence:'字幕出现疑似重复或自我纠正。先讲完，再核对红字。'});
  if(s.head&&headState?.tilted&&t-poseAt<1)extra.push({id:'head',type:'head',priority:2,title:'头部回到自然位置',evidence:`相对本轮基线偏斜约 ${Math.round(Math.abs(headState.delta))}°，已持续 2 秒。`});
  return extra;
}

function setPhase(value){
  phase=value;const running=['starting','active'].includes(phase),busy=['starting','active','finishing'].includes(phase);
  $('start').hidden=busy;$('stop').hidden=!busy;$('stop').disabled=phase==='finishing';
  $('stop').textContent=phase==='starting'?'取消启动':phase==='finishing'?'正在完成识别…':'■ 结束练习';
  $('sessionSettings').disabled=busy;$('snooze').disabled=!running;$('recalibrate').disabled=!camera.active;
  $('sessionState').textContent={idle:'准备开始',starting:'正在连接设备',active:'练习进行中',finishing:'设备已关闭 · 整理中',finished:'这一轮已完成'}[phase];
  $('stateDot').style.background=running?'#639148':'#9aaa9f';
  $('liveDot').style.background=camera.active||audio.active?'#c5df93':'#9aaa9f';
  $('stageLabel').textContent=running?(browserMode?'正在练习 · 在线语音 / 本地画面':'正在练习 · 本机处理'):phase==='finished'?'本轮练习已结束':'练习空间';
  $('start').innerHTML=phase==='finished'?'<span aria-hidden="true">↻</span> 开始新一轮':'<span aria-hidden="true">▶</span> 开始练习';
}

async function start(){
  if(!['idle','finished'].includes(phase))return;
  if(!$('useCamera').checked&&!$('useMic').checked){announce('至少选择摄像头或麦克风，再开始练习。');return;}
  if(!navigator.mediaDevices?.getUserMedia){announce('浏览器无法访问设备。请使用 Chrome / Edge 打开 http://127.0.0.1:8793 。');return;}
  browserMode=$('useMic').checked&&settings().captionProvider==='browser';
  if(browserMode&&!$('onlineSpeechConsent').checked){announce('请先勾选在线语音说明，或选择本地模式。');return;}
  if(browserMode&&!browserSpeech.Recognition){announce('当前浏览器不支持流式识别，请选择本地增量字幕。');return;}
  const epoch=++generation;announce('');startTime=null;endTime=0;startedAt=null;pace=new PaceTracker(settings().language);pose=new PoseTracker();policy=new CuePolicy();
  poseState=null;poseAt=0;cues=[];currentCue=null;muted=false;settingsHistory=[{time:0,...settings()}];metricHistory=[];lastMetricAt=-1;lateResultWarning=false;
  head=new HeadCoach();headState=null;issues=[];voiceWindows=[];reference=new ScriptGuide($('referenceScript').value,settings().language);faceFailed=false;
  clearPartial();committedEnd=0;
  $('history').replaceChildren();$('historyEmpty').hidden=false;$('cueCount').textContent='0 条提醒';$('transcript').replaceChildren();$('transcriptEmpty').hidden=false;$('review').hidden=true;
  $('liveCaption').replaceChildren();$('liveCaption').hidden=true;
  $('emptyTitle').textContent='正在为这次练习做准备';$('emptyText').textContent='首次加载模型稍需片刻，请允许所选设备权限。';
  $('toggleCues').textContent='暂停提醒';$('toggleCues').setAttribute('aria-pressed','false');setPhase('starting');
  const jobs=[];
  for(const [kind,enabled,input] of [['camera',$('useCamera').checked,camera],['audio',$('useMic').checked,audio]]){
    if(enabled)jobs.push(input.start(settings().language,{transcribe:!browserMode}).catch(error=>{if(epoch===generation&&error.name!=='AbortError')status(kind,'error',deviceError(error,kind==='camera'?'摄像头':'麦克风'));}));
    else status(kind,'off','本轮未启用');
  }
  await Promise.allSettled(jobs);if(epoch!==generation)return;
  if(!camera.active&&!audio.active){camera.stop();audio.cancel();setPhase('idle');$('emptyTitle').textContent='设备尚未连接';$('emptyText').textContent='查看连接状态中的原因，调整后再试一次。';return;}
  if(browserMode&&audio.active){try{browserSpeech.start(settings().language);}catch(error){status('audio','error',error.message);}}
  setPhase('active');
}

async function stop(message=''){
  if(phase==='finishing')return finalizing;
  if(!['starting','active'].includes(phase))return;
  const wasStarting=phase==='starting';generation++;endTime=now();face.stop();camera.stop();
  if(wasStarting){browserSpeech.cancel();audio.cancel();setPhase('finished');finishReview();return;}
  setPhase('finishing');if(message)announce(message);
  finalizing=(async()=>{
    const [finished]=await Promise.all([audio.finish(),browserSpeech.finish()]);const {incomplete}=finished;if(incomplete){lateResultWarning=true;announce('设备已关闭。最后一段识别等待超时，复盘仅包含已完成的片段。');}
    setPhase('finished');finishReview();finalizing=null;
  })();return finalizing;
}

function finishReview(){
  status('camera','off','已关闭');status('audio','off','已关闭');$('asrBadge').textContent='识别结束';
  $('emptyTitle').textContent='这一轮，辛苦了。';$('emptyText').textContent='摄像头与麦克风已关闭。回看下面的记录，再选一个小目标练习。';
  $('cameraEmpty').hidden=false;$('captureLabel').textContent='设备已释放';$('review').hidden=false;
  const units=pace.segments.filter(s=>s.valid!==false).reduce((n,s)=>n+s.units,0);
  const duration=pace.segments.filter(s=>s.valid!==false).reduce((n,s)=>n+s.end-s.start,0);
  const stat=$('reviewStats');stat.replaceChildren();
  for(const [value,label] of [[format(endTime),'练习时长'],[duration?Math.round(units*60/duration):'—',`已识别片段平均${settings().unit}`],[cues.length,'收到的提醒']]){const box=document.createElement('div'),strong=document.createElement('strong'),span=document.createElement('span');strong.textContent=value;span.textContent=label;box.append(strong,span);stat.append(box);}
  $('reviewNote').textContent=lateResultWarning?'部分音频片段未完成识别，均值只覆盖已识别片段。记录不包含录音录像。':'没有提醒不等于完美表现；也可能没有足够可靠的信号。选择一条有帮助的建议，下一轮只练这一点。';
  render();
}

function addCue(cue){
  currentCue=cue;cues.push(cue);$('cueCount').textContent=`${cues.length} 条提醒`;$('historyEmpty').hidden=true;
  const item=document.createElement('li'),time=document.createElement('time'),content=document.createElement('div'),title=document.createElement('strong'),evidence=document.createElement('p'),feedback=document.createElement('div');
  time.textContent=format(cue.time);content.className='history-content';title.textContent=cue.title;evidence.textContent=cue.evidence;feedback.className='feedback';
  for(const [value,label] of [['helpful','有帮助'],['incorrect','检测有误'],['intentional','这是有意的']]){
    const button=document.createElement('button');button.textContent=label;button.setAttribute('aria-pressed','false');button.addEventListener('click',()=>{cue.feedback=cue.feedback===value?null:value;cue.feedbackAt=now();for(const b of feedback.children){const selected=b===button&&cue.feedback===value;b.classList.toggle('selected',selected);b.setAttribute('aria-pressed',String(selected));}});feedback.append(button);
  }
  const disable=document.createElement('button');disable.textContent='本轮不再提醒这类';disable.addEventListener('click',()=>{const id={pace:'goalPace',posture:'goalPose',timer:'goalTime',voice:'goalVoice',head:'goalHead'}[cue.type];$(id).checked=false;recordSettings();disable.textContent='已关闭此类提醒';disable.disabled=true;});feedback.append(disable);
  content.append(title,evidence,feedback);item.append(time,content);$('history').prepend(item);
}
function render(){
  const t=now(),s=settings(),p=pace.snapshot(phase==='finishing'?endTime:t),live=['starting','active'].includes(phase);
  const extraCandidates=voiceFeedback(p,t,s);
  if(phase==='active'&&camera.active&&s.smile&&!faceFailed)face.start();
  else if((!camera.active||!s.smile)&& (face.model||face.loading))face.stop();
  $('faceStatus').textContent=!s.smile?'未开启 · 眼神功能暂缓':faceState.status==='loading'?'加载本地表情模型…':faceState.status==='error'?'表情模型不可用，可关闭后重试':faceState.status==='missing'?'脸部不清晰，暂停微笑提醒':faceState.status==='active'?'本地观察嘴角 · 不判断情绪':'开始练习后启用';
  drawOverlays();
  $('elapsed').textContent=format(phase==='finishing'?endTime:t);$('remaining').textContent=format(s.duration*60-t);$('durationTag').textContent=`${s.duration} 分钟`;
  $('timeFill').style.width=`${clamp(t/(s.duration*60)*100,0,100)}%`;$('timeDetail').textContent=t>=s.duration*60?`已超过计划 ${format(t-s.duration*60)}`:t>0?'留一些时间，给结尾和停顿':'按自己的节奏开始';
  $('rateUnit').textContent=s.language==='chinese'?'字 / 分钟':'词 / 分钟';$('settingUnit').textContent=s.unit;
  const scale=s.language==='chinese'?500:300;$('targetZone').style.left=`${clamp(s.minRate/scale*100,0,98)}%`;$('targetZone').style.width=`${clamp((s.maxRate-s.minRate)/scale*100,1,100-s.minRate/scale*100)}%`;
  $('rate').textContent=p.duration>=1&&p.totalUnits>0?p.rate:'—';$('rateMarker').hidden=p.rate===null||!p.totalUnits;$('rateMarker').style.left=`${clamp((p.rate||0)/scale*100,0,99)}%`;
  $('rateDetail').textContent=!p.duration?'等待第一段语音':!p.totalUnits?'尚未识别到有效语音':p.coverage<.85?'片段有缺失 · 暂停语速提醒':p.lag>15&&live?`结果已延迟 ${Math.round(p.lag)} 秒 · 暂停提醒`:`约 ${Math.round(p.duration)} 秒窗口 · ${live?`${Math.round(p.lag)} 秒前`:'本轮最后结果'}`;
  $('cameraEmpty').hidden=camera.active;$('recalibrate').disabled=!camera.active;
  const validPose=camera.active&&t-poseAt<1?poseState:null;
  if(!camera.active){$('poseValue').textContent='未检测';$('poseDetail').textContent=phase==='finished'?'设备已关闭':'开始后自然站立或坐好 3 秒';$('calibrationFill').style.width='0%';}
  else if(!validPose?.valid){$('poseValue').textContent='等待入镜';$('poseDetail').textContent='请让双肩清晰可见 · 暂停姿态提醒';$('calibrationFill').style.width='0%';}
  else if(!validPose.calibrated){$('poseValue').textContent='校准中';$('poseDetail').textContent='保持自然姿态约 3 秒';$('calibrationFill').style.width=`${validPose.progress*100}%`;}
  else{$('poseValue').textContent=validPose.span<4?'观察中':validPose.sway?'有些晃动':'相对稳定';$('poseDetail').textContent=validPose.span<4?'正在积累动作轨迹':`横向幅度约 ${Math.round(validPose.range*100)}% 肩宽 · ${validPose.upperOnly?'上半身':'肩髋入镜'}`;$('calibrationFill').style.width='100%';}
  $('framing').textContent=camera.active?(validPose?.calibrated?'姿态基线已校准 · 镜像预览':'保持肩部清晰入镜 · 自动校准'):'保持肩部入镜 · 光线充足';
  $('captureLabel').textContent=audio.active?(voiceActive?'正在听你说话':'麦克风已连接'):camera.active?'摄像头已连接':phase==='finished'?'设备已释放':'设备尚未开启';
  if(phase==='active'){
    const cue=policy.choose({now:t,pace:audio.active?p:null,pose:validPose,voiceActive,settings:s,enabled:!muted,extraCandidates});if(cue)addCue(cue);
    if(t-lastMetricAt>=1){metricHistory.push({time:Math.round(t*10)/10,rate:p.reliable?p.rate:null,rateCoverage:p.coverage,pose:validPose?.calibrated?{range:validPose.range,sway:validPose.sway,upperOnly:validPose.upperOnly}:null});lastMetricAt=t;}
    if(t>=1800)stop('本轮已达到 30 分钟，已自动结束并释放设备。');
    if(!camera.active&&!audio.active)stop('设备连接已中断，本轮练习已结束。');
  }
  const snoozed=t<policy.snoozedUntil;
  const fresh=currentCue&&t-currentCue.time<8&&!muted&&!snoozed&&live;
  $('cueCard').classList.toggle('has-cue',!!fresh);
  const title=muted?'安静练习，提醒已暂停。':snoozed?`给你 ${Math.ceil(policy.snoozedUntil-t)} 秒专注表达。`:fresh?currentCue.title:phase==='finished'?'练习结束，回看你的提醒足迹。':'先专注于你想说的话。';
  if($('cueTitle').textContent!==title)$('cueTitle').textContent=title;
  $('cueCategory').textContent=fresh?{pace:'语速节奏',posture:'身体稳定',timer:'时间提醒',voice:'语调与流畅度',head:'头部姿态'}[currentCue.type]:'你的轻声教练';
  $('cueEvidence').textContent=fresh?currentCue.evidence:muted?'摄像头和麦克风仍按当前设置工作，结束后可以查看记录。':snoozed?'检测继续进行，暂时不出现建议。':'有可靠、持续的信号时，才会出现一条简短建议。';
}
function recordSettings(){if(['starting','active'].includes(phase))settingsHistory.push({time:now(),...settings()});}
$('start').addEventListener('click',()=>start().catch(error=>{camera.stop();browserSpeech.cancel();audio.cancel();setPhase('idle');announce(error.message);}));
$('stop').addEventListener('click',()=>stop());
$('recalibrate').addEventListener('click',()=>{pose.reset();head.reset();headState=null;poseState=null;announce('请自然保持姿势约 3 秒。移动摄像头或切换坐姿后，建议重新校准。');});
$('snooze').addEventListener('click',()=>{policy.snooze(now());render();});
$('toggleCues').addEventListener('click',()=>{muted=!muted;$('toggleCues').textContent=muted?'恢复提醒':'暂停提醒';$('toggleCues').setAttribute('aria-pressed',String(muted));settingsHistory.push({time:now(),remindersMuted:muted});render();});
$('language').addEventListener('change',()=>{const zh=$('language').value==='chinese';$('minRate').value=zh?'180':'110';$('maxRate').value=zh?'260':'160';render();});
for(const id of ['minRate','maxRate'])$(id).addEventListener('change',()=>{
  const lo=Number($('minRate').value),hi=Number($('maxRate').value);
  if(!Number.isFinite(lo)||!Number.isFinite(hi)||lo<30||hi>600||hi<=lo){$('minRate').value=settings().language==='chinese'?180:110;$('maxRate').value=settings().language==='chinese'?260:160;announce('请填写 30–600 之间的范围，上限需要大于下限。已恢复初始范围，可重新设置。');}
  recordSettings();render();
});
for(const id of ['goalPace','goalPose','goalTime','goalVoice','goalHead','goalSmile','cooldown','duration'])$(id).addEventListener('input',()=>{if(id==='goalSmile')faceFailed=false;$('cooldownLabel').textContent=`${$('cooldown').value} 秒`;recordSettings();render();});
$('help').addEventListener('click',()=>$('helpDialog').showModal());for(const id of ['closeHelp','gotIt'])$(id).addEventListener('click',()=>$('helpDialog').close());
$('markIntentional').onclick=()=>{confirmIssue?.();confirmIssue=null;$('issueDialog').close();};$('closeIssue').onclick=()=>{$('issueDialog').close();confirmIssue=null;};
$('export').addEventListener('click',()=>{
  const data={schema:'stagecue-session-v2',startedAt,durationSeconds:endTime,language:pace.language,settings:settingsHistory,segments:pace.segments,cues,issues,metrics:metricHistory,limitations:['ASR-derived rate and disfluency candidates; not manually verified','Partial syllables may be omitted by ASR','Rule-based geometry and optional smile coefficients; not an emotion assessment','No raw audio or video included']};
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download=`stagecue-${(startedAt||new Date().toISOString()).replace(/[:.]/g,'-')}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
});
document.addEventListener('visibilitychange',()=>{if(document.hidden&&['starting','active'].includes(phase))stop('页面已进入后台，本轮已结束，摄像头和麦克风已关闭。');});
addEventListener('pagehide',()=>{generation++;face.stop();camera.stop();browserSpeech.cancel();audio.cancel();});
setInterval(render,250);render();
fetch('/api/status').then(r=>r.json()).then(s=>{if(s.missing.length){announce('本地模型文件不完整。请在项目目录运行 python stagecue/setup_models.py 后刷新。');$('start').disabled=true;}}).catch(()=>announce('无法连接本机服务，请重新启动 StageCue。'));

$('loadDemoScript').onclick=()=>{$('referenceScript').value=demoScript;$('language').value='english';$('language').dispatchEvent(new Event('change'));announce('讲稿已填入。可以故意把 simple 读成 small，或说 I I want，观察疑似口误红字。');};
function captionPrivacy(){const online=$('captionProvider').value==='browser';$('onlineSpeechNotice').hidden=!online;$('livePrivacyBadge').textContent=online?'在线语音可选 · 画面本地':'本机处理';$('livePrivacyText').textContent=online?'开启在线字幕后，麦克风音频由浏览器语音服务处理。画面仍在本机。':'音视频只在本机内存处理。结束练习后释放设备。';if(['idle','finished'].includes(phase))$('emptyText').textContent=online?'浏览器流式识别需联网；开始前请阅读并勾选在线语音说明。':'开启摄像头与麦克风开始练习，画面与声音不会上传，也不会自动保存。';}
$('captionProvider').onchange=captionPrivacy;
