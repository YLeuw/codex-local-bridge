import {describeCall,describeOutput,shellCommand} from './tool-format.js';

const element=(tag,cls,text)=>{const node=document.createElement(tag);node.className=cls;if(text!==undefined)node.textContent=text;return node;};
const pretty=value=>typeof value==='string'?value:JSON.stringify(value,null,2);
function toolData(item) {
  if(item.type==='collabAgentToolCall')return {title:'Native Codex agents',command:item.tool||'',output:''};
  if (item.type==='commandExecution') return {title:'Shell',command:shellCommand(item.command),output:item.aggregatedOutput};
  if (item.type==='savedToolCall') return {title:item.toolTitle || item.tool,command:item.commandPreview,output:item.outputPreview};
  if (item.type==='fileChange') return {title:'File changes',command:(item.changes || []).map(c=>c.path).join('\n'),output:(item.changes || []).map(c=>c.diff).filter(Boolean).join('\n')};
  if (item.type==='mcpToolCall' || item.type==='dynamicToolCall') {
    const title=[item.server,item.tool].filter(Boolean).join(' · ') || 'Tool call';
    return {title,command:pretty(item.arguments),output:describeOutput(item.error || item.result || item.contentItems).output};
  }
}
function outcome(item) {
  if (item.exitCode!=null) return item.exitCode===0?'✓ Success':'Failed · exit '+item.exitCode;
  if (item.error || item.status==='failed' || item.status==='Failed') return 'Failed';
  if (/interrupt|cancel|declin/i.test(item.status || '')) return 'Interrupted';
  if (/progress|running|pending/i.test(item.status || '')) return 'Running…';
  return item.status==='completed'?'✓ Success':'Finished';
}
export function toolCard(item,load,mediaUrl,compact=false) {
  const data=toolData(item);
  if (!data) return null;
  const card=element('article','message tool tool-card');
  // Long histories keep the full searchable preview in the document. Build
  // the interactive details only for the completed command being expanded.
  if(compact && item.type==='commandExecution' && item.status==='completed' && !item.imageCount){
    card.classList.add('history-command');
    const text=[
      data.command ? '$ '+data.command : '', data.output || ''
    ].filter(Boolean).join('\n\n');
    const short=text.length<=120 && text.split('\n').length<=4;
    const button=element('button','tool-toggle','•••');
    button.type='button';
    button.setAttribute('aria-label','Show Shell details');
    button.onclick=()=>{
      const full=toolCard(item,load,mediaUrl);
      card.classList.remove('history-command');
      card.replaceChildren(...full.childNodes);
      const details=card.querySelector('details');
      details.open=true;
      details.querySelector('summary').focus({preventScroll:true});
    };
    const title=data.title+' · '+outcome(item);
    if(short)card.append(title+'\n\n'+text,button);
    else card.append(title,element('pre','tool-preview',text),button);
    return card;
  }
  const top=element('div','tool-title',data.title);
  const preview=element('div','tool-preview');
  const command=element('pre','tool-command',(data.title==='Shell' && data.command?'$ ':'')+(data.command || ''));
  const output=element('pre','tool-output',data.output || '');
  preview.append(command,output);
  if(item.imageCount && mediaUrl) {
    const images=element('div','tool-images');
    for(let i=0;i<item.imageCount;i++){
      const source=mediaUrl(item.id,i);if(!source)continue;
      const image=document.createElement('img');image.loading='lazy';image.alt='Image viewed by Codex';
      image.src=source;images.append(image);
    }
    preview.append(images);
  }
  const status=element('span','tool-status',outcome(item));
  const details=element('details','tool-details');
  const summary=element('summary','tool-toggle','•••');
  summary.setAttribute('aria-label','Show '+data.title+' details');
  const content=element('div','tool-content');
  details.append(summary,content);
  card.append(top,preview,details,status);
  let loaded=false;
  details.ontoggle=async()=>{
    summary.setAttribute('aria-label',(details.open?'Hide ':'Show ')+data.title+' details');
    if (!details.open || loaded) return;
    loaded=true;
    try {
      let input=data.command, full=data.output;
      if (item.type==='savedToolCall') {
        content.textContent='Loading…';
        const raw=await load(item.id);
        const info=raw.display || describeCall(item.tool,raw.input);
        input=info.title==='Shell' && info.command ? '$ '+info.command : raw.input;
        full=typeof raw.display?.output==='string' ? raw.display.output : raw.output==null ? null : describeOutput(raw.output).output;
      }
      content.replaceChildren(element('strong','','Tool input'),element('pre','',input || '(empty input)'));
      if(full || full==null && outcome(item)==='Running…')content.append(element('strong','','Output'),element('pre','tool-full-output',full || 'Waiting for output…'));
    } catch (e) {
      content.replaceChildren(element('span','',e.message));
      const retry=element('button','subtle','Retry');
      retry.type='button'; retry.onclick=()=>{loaded=false;details.ontoggle();}; content.append(retry);
    }
  };
  return card;
}
