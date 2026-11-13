import test from 'node:test';
import assert from 'node:assert/strict';
import {countUnits,PaceTracker,PoseTracker,poseFeatures,CuePolicy,resample} from '../core.mjs';
import {AudioInput} from '../sensors.mjs';
import {createServer} from '../server.mjs';
const defaults={pace:true,posture:true,timer:true,duration:5,minRate:110,maxRate:160,cooldown:20,unit:'词/分'};
const speech={rate:200,reliable:true,duration:30};
test('language counts include apostrophes; Chinese mode explicitly counts only Han characters',()=>{
  assert.equal(countUnits("Let's practice a 3 minute talk."),6);assert.equal(countUnits('今天 AI 很好！','chinese'),4);assert.equal(countUnits('...'),0);
});
test('rate starts at microphone start; duplicate overlapping recognition cannot inflate counts',()=>{
  const tracker=new PaceTracker();assert.ok(tracker.add({start:12,end:20,text:Array(20).fill('word').join(' ')}));assert.equal(tracker.add({start:12,end:20,text:'duplicate'}),false);
  const p=tracker.snapshot(22);assert.equal(p.rate,150);assert.equal(p.coverage,1);assert.equal(p.reliable,true);assert.equal(p.totalUnits,20);
});
test('sliding window and late results cannot produce a live pace alert',()=>{
  const t=new PaceTracker();for(let i=0;i<5;i++)t.add({start:i*8,end:(i+1)*8,text:Array(20).fill('word').join(' ')});
  assert.equal(t.snapshot(40).duration,30);assert.equal(t.snapshot(40).rate,150);assert.equal(t.snapshot(60).reliable,false);
});
test('dropped chunks reduce coverage rather than being treated as silence',()=>{
  const t=new PaceTracker();t.add({start:0,end:8,text:'one two three four five six seven eight'});t.add({start:8,end:16,text:'',valid:false});t.add({start:16,end:24,text:'one two three four five six seven eight'});
  assert.equal(t.snapshot(24).coverage,2/3);assert.equal(t.snapshot(24).reliable,false);
});
test('no voice and insufficient data do not qualify for pace reminders',()=>{
  const t=new PaceTracker();t.add({start:0,end:8,text:''});assert.equal(t.snapshot(8).reliable,false);
});
test('pose requires visible shoulders; missing hips supports only upper-body tracking',()=>{
  const points=Array.from({length:33},()=>({x:.5,y:.5,visibility:0}));points[11]={x:.3,y:.3,visibility:.9};points[12]={x:.7,y:.3,visibility:.9};
  assert.equal(poseFeatures(points).upperOnly,true);points[11].visibility=.2;assert.equal(poseFeatures(points),null);
});
const feature=x=>({x,y:.3,width:.4,lean:0,quality:.9,upperOnly:false});
test('stable pose calibrates, a single deliberate step is not repeated sway',()=>{
  const t=new PoseTracker();let r;for(let i=0;i<=32;i++)r=t.update(feature(.5),i/10);assert.equal(r.calibrated,true);
  for(let i=33;i<=110;i++)r=t.update(feature(i<60?.5:.8),i/10);assert.equal(r.sway,false);
});
test('repeated movement triggers sway; missing-body gap clears stale trajectory',()=>{
  const t=new PoseTracker();for(let i=0;i<=32;i++)t.update(feature(.5),i/10);let r;
  for(let i=33;i<=130;i++)r=t.update(feature(.5+.16*Math.sin(i/5)),i/10);assert.equal(r.sway,true);
  t.update(null,15);r=t.update(feature(.5),15.1);assert.equal(r.sway,false);assert.equal(r.span,0);
});
test('calibration cannot silently span a long tracking gap',()=>{
  const t=new PoseTracker();for(let i=0;i<15;i++)t.update(feature(.5),i/10);t.update(null,8);assert.equal(t.update(feature(.5),9).calibrated,false);
});
test('cue waits for persistence and pause, then observes global cooldown',()=>{
  const p=new CuePolicy(),input={pace:speech,pose:null,settings:defaults,voiceActive:true};
  assert.equal(p.choose({...input,now:0}),null);assert.equal(p.choose({...input,now:3}),null);
  assert.equal(p.choose({...input,now:4,voiceActive:false}).id,'fast');assert.equal(p.choose({...input,now:9,voiceActive:false}),null);
});
test('snooze, mute, disabled goals and expired candidate suppress cues',()=>{
  const p=new CuePolicy(),input={pace:speech,settings:defaults,voiceActive:false};p.choose({...input,now:0});p.snooze(1,30);
  assert.equal(p.choose({...input,now:10}),null);assert.equal(p.choose({...input,now:40,enabled:false}),null);
  assert.equal(p.choose({...input,now:41,pace:{...speech,reliable:false}}),null);assert.equal(p.choose({...input,now:42}),null);
  assert.equal(p.choose({...input,now:45,settings:{...defaults,pace:false}}),null);
});
test('time reminder occurs once and has priority',()=>{
  const p=new CuePolicy();assert.equal(p.choose({now:271,settings:defaults}).id,'time');assert.equal(p.choose({now:310,settings:defaults}),null);
});
test('resampling preserves duration and DC amplitude',()=>{
  const out=resample(new Float32Array(48000).fill(.25),48000);assert.equal(out.length,16000);assert.ok(out.every(x=>Math.abs(x-.25)<1e-6));
});
test('late microphone permission after cancellation releases every track',async()=>{
  const originalWorker=globalThis.Worker,originalNavigator=Object.getOwnPropertyDescriptor(globalThis,'navigator');let grant,stopped=0,ready=0;
  globalThis.Worker=class{postMessage(message){queueMicrotask(()=>this.onmessage?.({data:{id:message.id,type:'ready'}}));}terminate(){}};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:()=>new Promise(resolve=>{grant=resolve;})}}});
  try{
    const input=new AudioInput({onLevel:()=>{},onResult:()=>{},onStatus:()=>{},onReady:()=>ready++,now:()=>0});
    const start=input.start('english');await new Promise(resolve=>setTimeout(resolve,1));input.cancel();grant({getTracks:()=>[{stop:()=>stopped++}]});
    await assert.rejects(start,{name:'AbortError'});assert.equal(stopped,1);assert.equal(ready,0);assert.equal(input.active,false);
  }finally{globalThis.Worker=originalWorker;if(originalNavigator)Object.defineProperty(globalThis,'navigator',originalNavigator);else delete globalThis.navigator;}
});
test('static server exposes only app files, uses local-only media policy and blocks mutation',async()=>{
  const server=createServer();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
  try{
    const home=await fetch(base);assert.equal(home.status,200);assert.match(await home.text(),/StageCue/);assert.equal(home.headers.get('permissions-policy'),'camera=(self), microphone=(self)');assert.match(home.headers.get('content-security-policy'),/connect-src 'self'/);
    for(const path of ['/server.mjs','/setup_models.py','/.env.local','/..%2fREADME.md'])assert.equal((await fetch(base+path)).status,404);
    assert.equal((await fetch(base,{method:'POST'})).status,405);assert.deepEqual((await(await fetch(base+'/api/status')).json()).missing,[]);
  }finally{await new Promise(resolve=>server.close(resolve));}
});
