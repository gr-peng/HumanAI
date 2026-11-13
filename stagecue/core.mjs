export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const mean = xs => xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : 0;
export function quantile(values, q) {
  if (!values.length) return 0;
  const a=[...values].sort((x,y)=>x-y), p=(a.length-1)*q, i=Math.floor(p);
  return a[i]+(a[Math.min(i+1,a.length-1)]-a[i])*(p-i);
}
export function countUnits(text, language='english') {
  const normalized=String(text).normalize('NFKC');
  return language==='chinese' ? (normalized.match(/\p{Script=Han}/gu)||[]).length
    : (normalized.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)||[]).length;
}

// Non-overlapping audio windows. Missing/overwritten windows never count as silence.
export class PaceTracker {
  constructor(language='english') { this.language=language; this.segments=[]; }
  add(segment) {
    if (!(segment.end>segment.start) || !Number.isFinite(segment.end)) return false;
    if (this.segments.some(s=>s.start<segment.end && s.end>segment.start)) return false;
    this.segments.push({...segment, units:countUnits(segment.text||'',this.language)});
    this.segments.sort((a,b)=>a.start-b.start); return true;
  }
  snapshot(now, windowSeconds=30) {
    const latest=this.segments.at(-1), end=latest?.end??0, start=Math.max(this.segments[0]?.start??0,end-windowSeconds);
    let duration=0, units=0;
    for(const s of this.segments) {
      const overlap=Math.max(0,Math.min(s.end,end)-Math.max(s.start,start));
      if(s.valid!==false) { duration+=overlap; units+=s.units*overlap/(s.end-s.start); }
    }
    const span=end-start, coverage=span>0?duration/span:0, lag=Math.max(0,now-end);
    const reliable=duration>=8 && coverage>=.85 && lag<=15 && units>=3;
    return {rate:duration?Math.round(units*60/duration):null, units, duration, coverage, lag,
      reliable, end, totalUnits:this.segments.filter(s=>s.valid!==false).reduce((n,s)=>n+s.units,0)};
  }
}

export function poseFeatures(points, aspect=4/3) {
  const visible = p => p && Number.isFinite(p.x) && Number.isFinite(p.y) &&
    (p.visibility??0)>=.65 && p.x>0 && p.x<1 && p.y>0 && p.y<1;
  if(!points || !visible(points[11]) || !visible(points[12])) return null;
  const l=points[11],r=points[12],width=Math.hypot((l.x-r.x)*aspect,l.y-r.y);
  if(width<.07) return null;
  const x=(l.x+r.x)/2,y=(l.y+r.y)/2;
  const hips=visible(points[23])&&visible(points[24]);
  const hx=hips?(points[23].x+points[24].x)/2:null;
  const hy=hips?(points[23].y+points[24].y)/2:null;
  return {x:x*aspect,y,width,lean:hips?Math.atan2((x-hx)*aspect,hy-y)*180/Math.PI:null,
    quality:Math.min(l.visibility,r.visibility), upperOnly:!hips};
}

export class PoseTracker {
  constructor(){this.reset();}
  reset(){this.baseline=null;this.calibration=[];this.samples=[];this.lastValid=null;}
  update(features, now) {
    if(!features){
      if(this.lastValid!==null && now-this.lastValid>1.5){this.samples=[];if(!this.baseline)this.calibration=[];}
      return {valid:false,calibrated:!!this.baseline,progress:0};
    }
    if(this.lastValid!==null && now-this.lastValid>1.5){this.samples=[];if(!this.baseline)this.calibration=[];}
    this.lastValid=now;
    if(!this.baseline){
      this.calibration.push({...features,t:now});
      const seconds=now-this.calibration[0].t;
      if(seconds>=3 && this.calibration.length>=15){
        this.baseline={width:quantile(this.calibration.map(x=>x.width),.5),
          lean:quantile(this.calibration.filter(x=>x.lean!==null).map(x=>x.lean),.5)};
      }
      if(!this.baseline)return{valid:true,calibrated:false,progress:clamp(seconds/3,0,1),upperOnly:features.upperOnly};
    }
    this.samples.push({...features,t:now}); this.samples=this.samples.filter(s=>now-s.t<=8);
    const values=this.samples.map(s=>s.x/this.baseline.width);
    const range=quantile(values,.9)-quantile(values,.1);
    // Count sustained changes of direction; one deliberate step is not repeated sway.
    let reversals=0,direction=0,anchor=values[0]||0;
    for(const v of values){const d=v-anchor;if(Math.abs(d)>.10){const sign=Math.sign(d);if(direction&&sign!==direction)reversals++;direction=sign;anchor=v;}}
    const span=this.samples.length?now-this.samples[0].t:0;
    return {valid:true,calibrated:true,progress:1,range,reversals,span,
      sway:span>=4&&range>.42&&reversals>=2,
      lean:features.lean===null?null:Math.abs(features.lean-this.baseline.lean),upperOnly:features.upperOnly};
  }
}

export class CuePolicy {
  constructor(){this.last=-Infinity;this.snoozedUntil=0;this.firstSeen=new Map();this.sentTime=false;}
  snooze(now,seconds=30){this.snoozedUntil=now+seconds;}
  choose({now,pace,pose,voiceActive,settings,enabled=true,extraCandidates=[]}) {
    const candidates=[...extraCandidates];
    if(settings.pace && pace?.reliable){
      if(pace.rate>settings.maxRate)candidates.push({id:'fast',type:'pace',priority:3,title:'稍慢一点，留出理解的空间',evidence:`近 ${Math.round(pace.duration)} 秒约 ${pace.rate} ${settings.unit}，高于目标上限 ${settings.maxRate}。`});
      else if(pace.rate<settings.minRate&&voiceActive)candidates.push({id:'slow',type:'pace',priority:2,title:'可以稍微加快节奏',evidence:`近 ${Math.round(pace.duration)} 秒约 ${pace.rate} ${settings.unit}，低于目标下限 ${settings.minRate}。`});
    }
    if(settings.posture&&pose?.valid&&pose.calibrated&&pose.sway)candidates.push({id:'sway',type:'posture',priority:2,title:'试着让身体稳定一些',evidence:`近 ${Math.round(pose.span)} 秒检测到反复横向移动，幅度约为肩宽的 ${Math.round(pose.range*100)}%。有意移动可忽略。`});
    if(settings.timer&&!this.sentTime&&now>=settings.duration*60-30)candidates.push({id:'time',type:'timer',priority:4,title:now>=settings.duration*60?'已到计划时间，可以收束了':'还剩约 30 秒，准备收束',evidence:`本轮计划 ${settings.duration} 分钟。`});
    const ids=new Set(candidates.map(c=>c.id));
    for(const key of this.firstSeen.keys())if(!ids.has(key))this.firstSeen.delete(key);
    for(const c of candidates)if(!this.firstSeen.has(c.id))this.firstSeen.set(c.id,now);
    if(!enabled||now<this.snoozedUntil||now-this.last<settings.cooldown)return null;
    const ready=candidates.filter(c=>c.type==='timer'||(now-this.firstSeen.get(c.id)>=2&&(!voiceActive||now-this.firstSeen.get(c.id)>=10)));
    const cue=ready.sort((a,b)=>b.priority-a.priority)[0];
    if(!cue)return null;
    this.last=now;this.firstSeen.delete(cue.id);if(cue.type==='timer')this.sentTime=true;
    return {...cue,time:now,feedback:null};
  }
}

export function resample(input, sourceRate, targetRate=16000){
  if(sourceRate===targetRate)return input.slice();
  // Area averaging provides a simple low-pass during downsampling.
  const ratio=sourceRate/targetRate, out=new Float32Array(Math.floor(input.length/ratio));
  for(let i=0;i<out.length;i++){
    const a=i*ratio,b=(i+1)*ratio;let sum=0;
    for(let j=Math.floor(a);j<Math.ceil(b);j++)sum+=(input[j]||0)*(Math.min(j+1,b)-Math.max(j,a));
    out[i]=sum/ratio;
  }
  return out;
}
