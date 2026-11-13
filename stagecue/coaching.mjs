import {quantile, resample} from './core.mjs';

export function tokens(text, language='english') {
  const pattern=language==='chinese'?/\p{Script=Han}|[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu:/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
  return [...String(text).matchAll(pattern)].map(m=>({text:m[0],key:m[0].normalize('NFKC').toLowerCase(),start:m.index,end:m.index+m[0].length}));
}

// Candidates, never a claim that an ASR transcript faithfully retained every false start.
export function speechIssues(text, language='english') {
  const ts=tokens(text,language), issues=[];
  const add=(type,start,end,message,extra={})=>{
    if(issues.some(i=>start<i.end&&end>i.start))return;
    issues.push({type,start,end,message,quote:text.slice(start,end),...extra});
  };
  for(let n=5;n>=1;n--)for(let i=0;i+2*n<=ts.length;i++) {
    if(ts.slice(i,i+n).every((t,j)=>t.key===ts[i+n+j].key)) {
      // A full stop often separates intentional repetition into independent sentences.
      const between=text.slice(ts[i+n-1].end,ts[i+n].start);
      if(/[.!?。！？]/u.test(between))continue;
      if(language==='chinese'&&n===1)continue;
      add('repeat',ts[i].start,ts[i+n-1].end,'疑似重复；可能是有意强调，请核对', {tokenStart:i,tokenEnd:i+n-1});
    }
  }
  for(let i=0;i+4<ts.length;i++)for(let gap=1;gap<=2;gap++) {
    const j=i+2+gap;
    if(ts[i].key===ts[j]?.key&&ts[i+1].key===ts[j+1]?.key&&!/[.!?。！？]/u.test(text.slice(ts[i+1].end,ts[j].start)))
      add('restart',ts[i].start,ts[j-1].end,'疑似重复开头后重说；也可能是修辞，请回听核对');
  }
  const fillers=language==='chinese'?/呃+|嗯+|额…/gu:/\b(?:uh+|um+|erm|er)\b/giu;
  for(const m of text.matchAll(fillers))add('filler',m.index,m.index+m[0].length,'疑似犹豫词；可保留自然停顿');
  const correction=language==='chinese'?/我是说|不对[，,]?|更正一下/gu:/\b(?:I mean|sorry,? I meant|rather, I)\b/giu;
  for(const m of text.matchAll(correction))add('restart',m.index,m.index+m[0].length,'疑似自我纠正；请回听前后文');
  const partial=/\b([a-z]{1,5})[-—]\s+([a-z]+)\b/giu;
  for(const m of text.matchAll(partial))if(m[2].toLowerCase().startsWith(m[1].toLowerCase()))add('restart',m.index,m.index+m[1].length+1,'疑似说到一半后重说；请回听确认');
  return issues.sort((a,b)=>a.start-b.start);
}

// Sequential, local reference alignment. Only isolated substitutions with matching neighbours
// are highlighted. Paraphrases, missing context and large deviations remain unjudged.
export class ScriptGuide {
  constructor(script='',language='english'){this.language=language;this.script=tokens(script,language);this.cursor=0;}
  preview(text) {const cursor=this.cursor;try{return this.compare(text);}finally{this.cursor=cursor;}}
  compare(text) {
    const said=tokens(text,this.language),ref=this.script;
    if(said.length<3||ref.length<3)return [];
    let best=null;
    const first=Math.max(0,this.cursor-10),last=Math.min(ref.length-said.length,this.cursor+100);
    for(let start=first;start<=last;start++) {
      let matches=0;for(let i=0;i<said.length;i++)if(said[i].key===ref[start+i]?.key)matches++;
      if(!best||matches>best.matches)best={start,matches};
    }
    if(!best||best.matches<3||best.matches/said.length<.7)return [];
    this.cursor=best.start+said.length;
    const issues=[];
    for(let i=1;i<said.length-1;i++)if(said[i].key!==ref[best.start+i].key&&said[i-1].key===ref[best.start+i-1].key&&said[i+1].key===ref[best.start+i+1].key) {
      issues.push({type:'script',start:said[i].start,end:said[i].end,quote:said[i].text,expected:ref[best.start+i].text,message:`与讲稿不同：讲稿为「${ref[best.start+i].text}」。可能是改述或识别误差`});
    }
    return issues;
  }
}

export function voiceStats(samples, rate=16000) {
  const x=resample(samples,rate,8000), pitches=[],levels=[];
  for(let start=0;start+512<=x.length;start+=1280) {
    let power=0,avg=0;for(let i=0;i<512;i++){power+=x[start+i]**2;avg+=x[start+i];}
    const rms=Math.sqrt(power/512);if(rms<.008)continue;
    levels.push(20*Math.log10(rms));avg/=512;
    let best=.6,bestLag=0;
    for(let lag=20;lag<=114;lag++) {
      let dot=0,a=0,b=0;
      for(let i=0;i<512-lag;i++){const u=x[start+i]-avg,v=x[start+i+lag]-avg;dot+=u*v;a+=u*u;b+=v*v;}
      const corr=dot/Math.sqrt(a*b||1);
      if(corr>best){best=corr;bestLag=lag;}
    }
    if(bestLag)pitches.push(8000/bestLag);
  }
  x.fill(0);
  const semi=pitches.map(p=>12*Math.log2(p));
  return {voicedFrames:pitches.length,rangeSemitones:pitches.length>=12?quantile(semi,.9)-quantile(semi,.1):null,levelDb:levels.length>=12?quantile(levels,.5):null};
}

export function headFeatures(points,aspect=4/3) {
  if(!points||![2,5,11,12].every(i=>(points[i]?.visibility??0)>=.75))return null;
  const [left,right]=[points[2],points[5]].sort((a,b)=>a.x-b.x);
  if((right.x-left.x)*aspect<.025)return null;
  return {tilt:Math.atan2(right.y-left.y,(right.x-left.x)*aspect)*180/Math.PI,x:(points[11].x+points[12].x)/2,y:Math.min(left.y,right.y),shoulderWidth:Math.abs(points[11].x-points[12].x)};
}

export class HeadCoach {
  constructor(){this.reset();}
  reset(){this.samples=[];this.baseline=null;this.since=null;this.last=null;}
  update(points,t,aspect) {
    const f=headFeatures(points,aspect);
    if(!f){this.since=null;this.last=null;if(this.baseline===null)this.samples=[];return null;}
    if(this.last!==null&&t-this.last>1){this.since=null;if(this.baseline===null)this.samples=[];}this.last=t;
    if(this.baseline===null){this.samples.push({...f,t});if(this.samples.length>=15&&t-this.samples[0].t>=3)this.baseline=quantile(this.samples.map(s=>s.tilt),.5);return {...f,ready:false};}
    const delta=f.tilt-this.baseline;
    if(Math.abs(delta)>12)this.since??=t;else this.since=null;
    return {...f,ready:true,delta,tilted:this.since!==null&&t-this.since>=2};
  }
}

export function renderMarkedText(element,text,issues,onSelect=()=>{}) {
  element.replaceChildren();let cursor=0;
  for(const issue of [...issues].sort((a,b)=>a.start-b.start)) {
    if(issue.start<cursor)continue;
    element.append(document.createTextNode(text.slice(cursor,issue.start)));
    const mark=document.createElement('button');mark.type='button';mark.className=`speech-mark${issue.feedback?' dismissed':''}`;mark.textContent=text.slice(issue.start,issue.end);mark.title=issue.message;mark.setAttribute('aria-label',`${mark.textContent}：${issue.message}`);mark.onclick=()=>onSelect(issue,mark);element.append(mark);cursor=issue.end;
  }
  element.append(document.createTextNode(text.slice(cursor)));
}

// Translate only supported, explicit intents; unsupported clauses stay visible for review.
export function parseInstructions(input,current={targetRate:140}) {
  const changes={},applied=[],pending=[];
  for(const clause of String(input).split(/[。；;\n，,]+|但是|但(?=要)|\b(?:but|and)\b/i).map(s=>s.trim()).filter(Boolean)) {
    let matched=false;
    const set=(key,value,label)=>{changes[key]=value;applied.push(label);matched=true;};
    const target=clause.match(/(?:语速|speed|pace)[^\d]{0,8}(\d{2,3})/i);
    if(/(?:增加|延长|加长).{0,6}停顿|停顿.{0,6}(?:长一点|更长)|longer pauses|more pauses|背景|手势|口型/i.test(clause)){pending.push(clause);continue;}
    const wordEdit=/[「“"].+[」”"]|(?:错词|口误|换词|替换|改成|改为|word|rewrite|replace|lip.?sync|口型|重配音|生成.*手势)/i.test(clause)&&!target;
    if(wordEdit){pending.push(clause);continue;}
    if(/语速|speed|pace/i.test(clause)&&/不要|不改|保留|保持|关闭|disable|keep|do not|don't/i.test(clause)){set('pace',false,'保留原语速');}
    else if(target){const n=Number(target[1]);if(n>=50&&n<=400){set('targetRate',n,`目标语速设为 ${n}`);changes.pace=true;}else{pending.push(clause);continue;}}
    else if(/慢一点|放慢|slow(?:er| down)?/i.test(clause)){set('targetRate',Math.max(50,Math.round(current.targetRate*.9)),'目标语速降低 10%');changes.pace=true;}
    else if(/快一点|加快|speed up|faster/i.test(clause)){set('targetRate',Math.min(400,Math.round(current.targetRate*1.1)),'目标语速提高 10%');changes.pace=true;}
    for(const [pattern,key,label] of [[/停顿|pauses?/i,'pauses','收紧长停顿'],[/音量|volume/i,'level','平衡音量'],[/降噪|噪声|噪音|noise/i,'denoise','轻度降噪'],[/姿态|动作|晃动|posture|motion/i,'motion','轻度姿态平滑'],[/语调|intonation|pitch/i,'tone','实验性语调轮廓']]) {
      if(pattern.test(clause))set(key,!/不要|关闭|不改|保留|保持|disable|keep|without|do not|don't/i.test(clause),label+(/不要|关闭|不改|保留|保持|disable|keep|without|do not|don't/i.test(clause)?'：关闭':'：开启'));
    }
    if(!matched)pending.push(clause);
  }
  return {input,changes,applied,pending};
}

// Bound candidates to actual Whisper timestamps. Never estimate edit boundaries from character count.
export function timedIssues(words,language='english') {
  let text='';const ranges=[];
  for(const word of words){if(text&&language!=='chinese')text+=' ';const start=text.length;text+=word.text.trim();ranges.push({...word,charStart:start,charEnd:text.length});}
  return speechIssues(text,language).map((issue,i)=>{
    const touched=ranges.filter(w=>w.charEnd>issue.start&&w.charStart<issue.end);
    const start=touched[0]?.timestamp?.[0],end=touched.at(-1)?.timestamp?.[1];
    const exact=touched[0]?.charStart===issue.start&&/^[\p{P}\s]*$/u.test(text.slice(issue.end,touched.at(-1)?.charEnd));
    return {...issue,id:`candidate-${i}`,sourceStart:start,sourceEnd:end,cuttable:exact&&Number.isFinite(start)&&Number.isFinite(end)&&end-start>=.08&&end-start<4&&['repeat','filler'].includes(issue.type)};
  });
}
