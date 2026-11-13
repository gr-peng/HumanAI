import test from 'node:test';
import assert from 'node:assert/strict';
import {speechIssues,ScriptGuide,voiceStats,HeadCoach,parseInstructions,timedIssues} from '../coaching.mjs';
import {generationRequest,repairProviders} from '../repair-provider.mjs';

test('flags transcript repetitions and false starts as candidates, not grammatical errors',()=>{
  assert.equal(speechIssues('I I want readable code.')[0].type,'repeat');
  assert.equal(speechIssues('not only that, not only can you read it')[0].type,'restart');
  assert.equal(speechIssues('re- readable code')[0].type,'restart');
  assert.equal(speechIssues('re-readable code').length,0);
  assert.equal(speechIssues('So reading readable code and organizing code is also a big part.').length,0);
  assert.equal(speechIssues('Um, I mean this example.').length,2);
  assert.equal(speechIssues('This is good. This is good.').length,0);
  assert.equal(speechIssues('我们我们需要重试','chinese')[0].quote,'我们');
  assert.equal(speechIssues('谢谢大家','chinese').length,0);
});

test('script guidance needs strong local context and does not mark paraphrases',()=>{
  const guide=new ScriptGuide('Today we write readable code for everyone. Then we test the application carefully.');
  assert.equal(guide.compare('Today we write reliable code for everyone.')[0].expected,'readable');
  assert.equal(guide.compare('Then we test this application carefully.')[0].expected,'the');
  assert.deepEqual(new ScriptGuide('A completely different talk about education and public health.').compare('Today we write readable code for everyone.'),[]);
  assert.deepEqual(new ScriptGuide('我们今天练习公共演讲','chinese').compare('我们今天练习公开演讲').map(x=>x.expected),['共']);
});

test('cuts require usable word timestamps; missing or combined timestamps cannot invent precise ranges',()=>{
  const words=[{text:'I',timestamp:[0,.2]},{text:'I',timestamp:[.3,.5]},{text:'write',timestamp:[.6,.8]}];
  assert.equal(timedIssues(words)[0].cuttable,true);
  assert.equal(timedIssues([{text:'I I',timestamp:[0,.5]}])[0].cuttable,false);
  assert.equal(timedIssues([{text:'um',timestamp:[null,null]}])[0].cuttable,false);
});

test('silence cannot generate pitch advice, constant voice can',()=>{
  assert.equal(voiceStats(new Float32Array(16000*4)).rangeSemitones,null);
  const x=Float32Array.from({length:16000*4},(_,i)=>.1*Math.sin(2*Math.PI*200*i/16000));
  const v=voiceStats(x);assert.ok(v.voicedFrames>=12);assert.ok(v.rangeSemitones<.5);
});

function headPoints(angle=0){const p=Array.from({length:33},()=>({x:.5,y:.5,visibility:1}));p[2]={x:.45,y:.25,visibility:1};p[5]={x:.55,y:.25+Math.tan(angle*Math.PI/180)*.1*4/3,visibility:1};p[11]={x:.35,y:.4,visibility:1};p[12]={x:.65,y:.4,visibility:1};return p;}
test('head tilt needs personal calibration, persistence, and visible features',()=>{
  const coach=new HeadCoach();for(let t=0;t<=3.2;t+=.15)coach.update(headPoints(5),t,4/3);
  assert.equal(coach.update(headPoints(25),3.4,4/3).tilted,false);
  let state;for(let t=3.5;t<6;t+=.15)state=coach.update(headPoints(25),t,4/3);
  assert.equal(state.tilted,true);
  assert.equal(coach.update(null,6,4/3),null);
  assert.equal(coach.update(headPoints(25),6.1,4/3).tilted,false);
});

test('instructions keep unknown requests pending and respect mixed enable/disable clauses',()=>{
  const p=parseInstructions('语速改为150；不要改姿态；平衡音量，轻度降噪；把最后一句的口误改掉',{targetRate:140});
  assert.equal(p.changes.targetRate,150);assert.equal(p.changes.motion,false);assert.equal(p.changes.level,true);assert.equal(p.changes.denoise,true);assert.equal(p.pending.length,1);
  const q=parseInstructions('不要改音量，但要降噪');assert.equal(q.changes.level,false);assert.equal(q.changes.denoise,true);
  assert.equal(parseInstructions('把“语调”替换为“声音”').applied.length,0);
  assert.equal(parseInstructions('换一个背景').pending.length,1);
  assert.equal(parseInstructions('语速改为999').applied.length,0);
  assert.equal(parseInstructions('不要把语速改为150').changes.pace,false);
  assert.equal(parseInstructions('停顿更长一点').applied.length,0);
});

test('future generation contract grants no upload permission and advertises no active provider',()=>{
  const request=generationRequest({sourceId:'12345678-1234-1234-1234-123456789abc',instructions:'replace a word'});
  assert.equal(request.uploadAuthorized,false);assert.equal(request.status,'awaiting-provider');assert.equal(repairProviders.generative.enabled,false);
});
