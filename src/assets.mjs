import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {ROOT,RUNTIME} from './config.mjs';
import {pruneWebBuilds,createBuildLease} from './web-build-retention.mjs';
export const assets={
  '/queue-attempts.js':['queue-attempts.js','text/javascript'],
  '/form-attempts.js':['form-attempts.js','text/javascript'],
  '/composer-attempts.js':['composer-attempts.js','text/javascript'],
  '/stop-attempts.js':['stop-attempts.js','text/javascript'],
  '/media-url.js':['media-url.js','text/javascript'],
  '/message-content.js':['message-content.js','text/javascript'],
  '/message-actions.js':['message-actions.js','text/javascript'],
  '/message-content.css':['message-content.css','text/css'],
  '/message-actions.css':['message-actions.css','text/css'],
  '/startup.js':['startup.js','text/javascript'],
  '/model-controls.js':['model-controls.js','text/javascript'],
  '/native-review.js':['native-review.js','text/javascript'],
  '/review-state.js':['review-state.js','text/javascript'],
  '/device-identity.js':['device-identity.js','text/javascript'],
  '/device-fingerprint.js':['device-fingerprint.js','text/javascript'],
  '/devices.js':['devices.js','text/javascript'],
  '/attention.js':['attention.js','text/javascript'],
  '/schedule-time.js':['schedule-time.js','text/javascript'],
  '/channel-crypto.js':['channel-crypto.js','text/javascript'],
  '/permission-profile.js':['permission-profile.js','text/javascript'],
  '/mcp-tool-approval.js':['mcp-tool-approval.js','text/javascript'],
  '/attachments.js':['attachments.js','text/javascript'],
  '/composer-drafts.js':['composer-drafts.js','text/javascript'],
  '/child-chats.js':['child-chats.js','text/javascript'],
  '/supervisors.js':['supervisors.js','text/javascript'],
  '/session-controls.js':['session-controls.js','text/javascript'], '/session-controls.css':['session-controls.css','text/css'],
  '/mobile.css':['mobile.css','text/css'], '/viewport.js':['viewport.js','text/javascript'],
  '/tool-format.js':['tool-format.js','text/javascript'], '/tool-card.js':['tool-card.js','text/javascript'], '/tool-card.css':['tool-card.css','text/css'],
  '/wire.js':['wire.js','text/javascript'],
  '/':['index.html','text/html'], '/app.js':['app.js','text/javascript'], '/requests.js':['requests.js','text/javascript'],
  '/live-socket.js':['live-socket.js','text/javascript'], '/queue.js':['queue.js','text/javascript'], '/live-state.js':['live-state.js','text/javascript'],
  '/style.css':['style.css','text/css'], '/scheduling.css':['scheduling.css','text/css'], '/questions.css':['questions.css','text/css'],
  '/composer.js':['composer.js','text/javascript'], '/composer.css':['composer.css','text/css'],
  '/sw.js':['sw.js','text/javascript']
};
export const assetContents=Object.fromEntries(Object.values(assets).map(([file])=>[file,fs.readFileSync(path.join(ROOT,'public',file))]));
export const buildId=crypto.createHash('sha256').update(Object.values(assetContents).join('\n')).digest('hex').slice(0,20);
export const shellPaths=Object.keys(assets).filter(p=>p!=='/sw.js');

const buildRoot=path.join(RUNTIME,'web-builds');
const buildDir=path.join(buildRoot,buildId);
fs.mkdirSync(buildDir,{recursive:true});
for(const [file,buffer]of Object.entries(assetContents)){
  let text=buffer.toString();
  if(file.endsWith('.js') && file!=='sw.js')text=text.replace(/(['"])(\.\/?[\w./-]+\.js)\1/g,(match,quote,url)=>quote+url+'?v='+buildId+quote);
  if(file==='index.html')text=text.replace(/((?:src|href)=["'])(\/[\w.-]+\.(?:js|css))(["'])/g,(match,before,url,after)=>before+url+'?v='+buildId+after);
  text=text.replaceAll('__BRIDGE_BUILD__',buildId).replace('__BRIDGE_SHELL_PATHS__',JSON.stringify(shellPaths.map(p=>p+'?v='+buildId)));
  fs.writeFileSync(path.join(buildDir,file),text);
}
const renewBuildLease=createBuildLease(buildRoot);
try{pruneWebBuilds(buildRoot,buildId,Object.keys(assetContents));}catch{/* Cache retention must not prevent startup; durable state is never touched. */}
export function staticAsset(pathname,version=buildId) {
  const file=assets[pathname]?.[0];
  if(!file || !/^[0-9a-f]{20}$/.test(version))return null;
  try{const bytes=fs.readFileSync(path.join(buildRoot,version,file));renewBuildLease(version);return bytes;}catch{return null;}
}
