export function imageDrafts({upload,render,notice,changed=()=>{},release=async()=>{}}) {
  const files=document.getElementById('image-files'),container=document.getElementById('image-drafts'),form=document.getElementById('composer');
  const drafts=[];
  const pending=new Set();
  let generation=0;
  function draw(){
    container.hidden=!drafts.length;container.replaceChildren();
    form.dataset.imageCount=drafts.length;form.dataset.uploading=String(drafts.some(d=>!d.id));render();
    for(const draft of drafts){
      const card=document.createElement('div');card.className='image-draft';
      const image=document.createElement(draft.preview?'img':'span');if(draft.preview){image.src=draft.preview;image.alt=draft.name;}else image.textContent='Preparing image…';
      const remove=document.createElement('button');remove.type='button';remove.textContent='×';remove.setAttribute('aria-label','Remove '+draft.name);
      remove.onclick=()=>{draft.cancelled=true;drafts.splice(drafts.indexOf(draft),1);if(draft.id)void release(draft.id).catch(()=>{});if(draft.preview)URL.revokeObjectURL(draft.preview);changed();draw();};
      card.append(image,remove);container.append(card);
    }
  }
  document.getElementById('add-images').onclick=()=>files.click();
  async function addFiles(originals){
    const mine=generation;
    for(const original of originals){
      if(mine!==generation)break;
      if(drafts.length>=4){notice('Attach up to four images.',true);break;}
      const draft={preview:null,name:original.name||'Pasted image'};drafts.push(draft);changed();draw();
      let file=original;
      if(!['image/png','image/jpeg','image/webp'].includes(file.type)){
        try {
          const image=await createImageBitmap(file),canvas=document.createElement('canvas');
          const ratio=Math.min(1,3072/Math.max(image.width,image.height));
          canvas.width=Math.round(image.width*ratio);canvas.height=Math.round(image.height*ratio);
          canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);image.close();
          const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.9));
          if(!blob)throw Error('Conversion unavailable');file=blob;
        }catch{if(drafts.includes(draft)){drafts.splice(drafts.indexOf(draft),1);changed();draw();notice('This photo could not be opened. Choose a JPEG or PNG image.',true);}continue;}
      }
      if(mine!==generation||!drafts.includes(draft))continue;
      draft.preview=URL.createObjectURL(file);draw();
      try{const result=await upload(file);draft.id=result.id;if(draft.cancelled)void release(result.id).catch(()=>{});else if(drafts.includes(draft))changed();}
      catch(error){
        if(drafts.includes(draft)){
          if(error.code==='phone_access_disabled')draft.error=error.message;
          else drafts.splice(drafts.indexOf(draft),1);
          changed();notice(error.message,true);
        }
        if(!drafts.includes(draft))URL.revokeObjectURL(draft.preview);
      }
      draw();
    }
  }
  function add(originals){
    const operation=addFiles(originals);pending.add(operation);
    operation.finally(()=>pending.delete(operation)).catch(error=>notice(error.message,true));
  }
  files.onchange=()=>{
    const selected=[...files.files];
    files.value='';
    add(selected);
  };
  form.addEventListener('paste',event=>{
    const clipboard=event.clipboardData;if(!clipboard)return;
    let images=[...clipboard.items||[]].filter(item=>item.kind==='file'&&item.type.startsWith('image/')).map(item=>item.getAsFile()).filter(Boolean);
    if(!images.length)images=[...clipboard.files||[]].filter(file=>file.type.startsWith('image/'));
    if(!images.length)return;
    event.preventDefault();add(images);
  });
  return {
    async whenIdle(){while(pending.size)await Promise.allSettled([...pending]);},
    uploading:()=>pending.size>0,
    ids:()=>drafts.map(d=>d.id),
    snapshot:()=>drafts.slice(),
    restore(rows){generation++;drafts.splice(0,drafts.length,...rows);draw();},
    clear(ids){for(const draft of [...drafts])if(ids.includes(draft.id)){drafts.splice(drafts.indexOf(draft),1);URL.revokeObjectURL(draft.preview);}draw();}
  };
}
