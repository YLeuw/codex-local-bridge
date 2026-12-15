const byId=id=>document.getElementById(id);
const effortLabel=value=>({xhigh:'Extra high',max:'Max',ultra:'Ultra'}[value]||value?.replace(/^./,c=>c.toUpperCase())||'Default');
function current(detail){
  const settings=detail?.settings,mode=settings?.collaborationMode?.settings;
  return {model:mode?.model||settings?.model,effort:mode?.reasoning_effort!==undefined?mode.reasoning_effort:settings?.effort};
}
export function installModelControls({api,getDetail,refresh,notice,requestId}){
  const button=byId('model-options'),dialog=byId('model-dialog'),model=byId('model-select'),effort=byId('effort-select'),apply=byId('apply-model'),error=byId('model-error');
  let catalogue=[],opened=null,loading=false,saving=false,generation=0;
  function options(select,rows,value){
    select.replaceChildren();
    for(const row of rows){const option=document.createElement('option');option.value=row.value;option.textContent=row.label;select.append(option);}
    select.value=value;
  }
  function description(){
    const row=catalogue.find(row=>row.model===model.value)?.supportedReasoningEfforts.find(row=>row.reasoningEffort===effort.value);
    byId('effort-description').textContent=row?.description||'';
  }
  function efforts(preferred){
    const row=catalogue.find(row=>row.model===model.value),rows=row?.supportedReasoningEfforts||[];
    const selected=rows.some(row=>row.reasoningEffort===preferred)?preferred:row?.defaultReasoningEffort;
    options(effort,rows.map(row=>({value:row.reasoningEffort,label:effortLabel(row.reasoningEffort)})),selected||rows[0]?.reasoningEffort||'');
    description();apply.disabled=loading||saving||!model.value||!effort.value;
  }
  model.onchange=()=>efforts(effort.value);effort.onchange=description;
  button.onclick=async()=>{
    const detail=getDetail();if(!detail?.controlled)return;
    const mine=++generation;
    opened={threadId:detail.thread.id,revision:detail.modelSettingsRevision};
    loading=true;error.textContent='';byId('effort-description').textContent='Loading Codex options…';
    model.disabled=effort.disabled=apply.disabled=true;
    dialog.showModal();
    try{
      const result=await api('/api/models?threadId='+encodeURIComponent(opened.threadId));
      if(mine!==generation||!dialog.open)return;
      catalogue=result.data||[];
      if(!catalogue.length)throw Error('Codex has no model options available. Reopen this picker to try again.');
      const value=current(getDetail());
      const selected=catalogue.some(row=>row.model===value.model)?value.model:'';
      const rows=catalogue.map(row=>({value:row.model,label:row.displayName}));
      if(!selected)rows.unshift({value:'',label:'Choose a model'});
      options(model,rows,selected);loading=false;model.disabled=effort.disabled=false;efforts(value.effort);
      render(getDetail());
    }catch(e){if(mine===generation){loading=false;error.textContent=e.message;byId('effort-description').textContent='';}}
  };
  byId('cancel-model').onclick=()=>dialog.close();
  dialog.addEventListener('cancel',event=>{if(saving)event.preventDefault();});
  dialog.addEventListener('close',()=>{generation++;opened=null;});
  byId('model-form').onsubmit=async event=>{
    event.preventDefault();if(!opened||saving||loading||apply.disabled)return;
    const chosen={...opened};saving=true;apply.disabled=model.disabled=effort.disabled=byId('cancel-model').disabled=true;
    try{
      await api('/api/threads/'+chosen.threadId+'/settings',{requestId:requestId(),model:model.value,effort:effort.value,expectedRevision:chosen.revision});
      dialog.close();await refresh();notice('Model settings updated for new responses.');
    }catch(e){error.textContent=e.message;apply.disabled=true;}
    finally{saving=false;byId('cancel-model').disabled=false;render(getDetail());}
  };
  function render(detail){
    button.disabled=!detail?.controlled||saving;
    const value=current(detail),name=catalogue.find(row=>row.model===value.model)?.displayName;
    const fallback=value.model?.replace(/^gpt-/i,'GPT-').replace(/-(sol|astra|terra|luna)$/i,(_,suffix)=>' '+suffix[0].toUpperCase()+suffix.slice(1));
    button.textContent=value.model?(name||fallback)+' · '+effortLabel(value.effort):'Model & reasoning';
    button.title='Model and reasoning effort: '+button.textContent;
    if(dialog.open&&opened){
      if(detail?.thread.id!==opened.threadId){dialog.close();return;}
      if(!saving&&detail.modelSettingsRevision!==opened.revision){
        error.textContent='Settings changed in Codex. Close and reopen this picker to use the latest settings.';
        apply.disabled=model.disabled=effort.disabled=true;
      }
    }
  }
  const newModel=byId('new-model-select'),newEffort=byId('new-effort-select');
  let newCatalogue=[],newGeneration=0;
  newModel.onchange=()=>{
    const row=newCatalogue.find(row=>row.model===newModel.value);
    newEffort.disabled=!row;
    options(newEffort,row?row.supportedReasoningEfforts.map(option=>({value:option.reasoningEffort,label:effortLabel(option.reasoningEffort)})):[{value:'',label:'Use Codex default'}],row?.defaultReasoningEffort||'');
  };
  async function prepareNew(){
    const mine=++newGeneration;
    if(!newModel.value)newModel.onchange();
    byId('new-model-error').textContent='';
    try{
      const result=await api('/api/models');
      if(mine!==newGeneration||!byId('new-dialog').open)return;
      const selected=newModel.value, effort=newEffort.value, catalogue=result.data||[];
      // A reopened form may be reconciling an already accepted create. Never
      // silently change its request by substituting the current default.
      if(selected&&!catalogue.some(row=>row.model===selected&&
        row.supportedReasoningEfforts.some(option=>option.reasoningEffort===effort))){
        byId('new-model-error').textContent='The previous selection is missing from the current list. It is kept for this retry.';
        return;
      }
      newCatalogue=catalogue;
      options(newModel,[{value:'',label:'Use Codex default'},...newCatalogue.map(row=>({value:row.model,label:row.displayName}))],selected);
      newModel.onchange();
      if(selected)newEffort.value=effort;
    }catch{if(mine===newGeneration)byId('new-model-error').textContent='Model options could not be loaded. You can still start with the Codex default.';}
  }
  return {render,prepareNew,newSelection:()=>newModel.value?{model:newModel.value,effort:newEffort.value}:{}};
}
