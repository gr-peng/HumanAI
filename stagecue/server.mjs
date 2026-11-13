import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRepairApi} from './repair-api.mjs';
export const root=path.dirname(fileURLToPath(import.meta.url));
const mime={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json','.wasm':'application/wasm','.onnx':'application/octet-stream','.task':'application/octet-stream','.wav':'audio/wav','.mp4':'video/mp4','.webm':'video/webm','.jpg':'image/jpeg','.svg':'image/svg+xml'};
const headers={'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Permissions-Policy':'camera=(self), microphone=(self)',
  'Content-Security-Policy':"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"};
export function createServer(){const repair=createRepairApi(headers);const server=http.createServer(async(req,res)=>{
  let name;try{name=decodeURIComponent(new URL(req.url,'http://localhost').pathname);}catch{res.writeHead(400).end();return;}
  const host=req.headers.host?.split(':')[0];
  if(!['127.0.0.1','localhost','[::1]'].includes(host)){res.writeHead(403).end('Local access only');return;}
  if(await repair(req,res,new URL(req.url,'http://localhost')))return;
  if(!['GET','HEAD'].includes(req.method)){res.writeHead(405,headers).end();return;}
  if(name==='/api/status'){
    const required=['models/pose_landmarker_lite.task','models/whisper-tiny/onnx/encoder_model_quantized.onnx','models/whisper-tiny/onnx/decoder_model_merged_quantized.onnx','vendor/vision.mjs','vendor/transformers.js'];
    res.writeHead(200,{...headers,'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify({app:'StageCue',missing:required.filter(p=>!fs.existsSync(path.join(root,p)))}));return;
  }
  if(name==='/')name='/index.html';
  const allowed=/^\/(index\.html|styles\.css|app\.mjs|core\.mjs|coaching\.mjs|face-input\.mjs|experience\.css|repair-provider\.mjs|cloud-ui\.mjs|browser-speech\.mjs|sensors\.mjs|speech-worker\.mjs|audio-worklet\.mjs|diagnostics\.html|diagnostics\.mjs|repair\.html|repair\.css|repair\.mjs|vendor\/[\w./-]+|models\/[\w./-]+|fixtures\/[\w.-]+)$/.test(name);
  const target=path.resolve(root,'.'+name);
  if(!allowed||name.includes('..')||!target.startsWith(root+path.sep)){res.writeHead(404,headers).end('Not found');return;}
  fs.stat(target,(error,stat)=>{
    if(error||!stat.isFile()){res.writeHead(404,headers).end('Not found');return;}
    res.writeHead(200,{...headers,'Content-Type':mime[path.extname(target)]||'application/octet-stream','Content-Length':stat.size,
      'Cache-Control':/^\/(vendor|models)\//.test(name)?'public, max-age=86400':'no-store'});
    if(req.method==='HEAD'){res.end();return;}
    const stream=fs.createReadStream(target);stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());stream.pipe(res);
  });
});server.on('close',repair.close);return server;}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const port=Number(process.env.STAGECUE_PORT||8793),server=createServer();
  server.listen(port,'127.0.0.1',()=>console.log(`StageCue ready: http://127.0.0.1:${port}`));
  server.on('error',e=>{console.error(e.message);process.exitCode=1;});
}
