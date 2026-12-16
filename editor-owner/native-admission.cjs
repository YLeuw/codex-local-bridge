const path=require('node:path');
const validId=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,120}$/.test(value)&&!['__proto__','constructor','prototype'].includes(value);
const fail=(message,code='invalid_native_queue_operation',status=400)=>{throw Object.assign(new Error(message),{code,status});};

// Only known phone input crosses this boundary. Native context and permission
// choices must come from the verified editor, never from browser parameters.
function validateAdmission(request){
  if(!request||typeof request!=='object'||Array.isArray(request)||Object.keys(request).some(key=>!['threadId','id','text','attachments'].includes(key))||!validId(request.threadId)||!validId(request.id)||typeof request.text!=='string'||request.text.length>50000)fail('Invalid native queue admission.');
  const attachments=request.attachments??[];
  if(!Array.isArray(attachments)||attachments.length>4||new Set(attachments).size!==attachments.length||attachments.some(id=>typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))||!request.text.trim()&&!attachments.length)fail('Invalid native queue admission.');
  return {...request,attachments};
}

function nativeMessage(request,{cwd,images=[],options,createdAt=Date.now()}){
  request=validateAdmission(request);
  if(typeof cwd!=='string'||!path.isAbsolute(cwd)||!options||typeof options!=='object'||Array.isArray(options)||!Number.isSafeInteger(createdAt)||createdAt<0)fail('Native thread defaults are unavailable.','native_queue_unsupported',409);
  if(!Array.isArray(images)||images.length!==request.attachments.length||images.some((image,index)=>image?.id!==request.attachments[index]||typeof image.src!=='string'||!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image.src)))fail('An attached native image is unavailable.');
  return {
    id:request.id,text:request.text,cwd,createdAt,
    context:{prompt:request.text,addedFiles:[],fileAttachments:[],ideContext:null,imageAttachments:structuredClone(images)},
    submissionOptions:{...structuredClone(options),clientUserMessageId:request.id}
  };
}

// Only inspect the editor's existing conversation. Trying to resume it in
// order to check eligibility would change ownership during a read.
function supportsQueueTarget(conversation,threadId){
  if(!conversation||typeof conversation!=='object'||Array.isArray(conversation))return false;
  if(threadId && conversation.id!=null && conversation.id!==threadId)return false;
  if(conversation.resumeState!=null && conversation.resumeState!=='resumed')return false;
  if(conversation.archived===true || conversation.ephemeral===true)return false;
  // Native child conversations are read-only in the phone interface.
  return conversation.source!=='subAgent' && conversation.source?.subAgent==null;
}

// Replay through the editor with the thread's current server permissions. A
// phone input does not inherit a different queued message's captured overrides
// or the native composer's unrelated draft/context.
function nativeDefaults(conversation,cwd,threadId){
  if(!supportsQueueTarget(conversation,threadId))fail('This chat cannot accept native queued messages.','native_queue_unsupported',409);
  const settings=conversation?.latestThreadSettings,mode=conversation?.latestCollaborationMode;
  if(conversation?.resumeState!=='resumed'||conversation.mode==='durable'||conversation.ephemeral===true||typeof cwd!=='string'||!path.isAbsolute(cwd)||!settings||typeof settings!=='object'||!mode||!['default','plan'].includes(mode.mode)||typeof mode.settings?.model!=='string'||!mode.settings.model.trim()||!['user','auto_review'].includes(settings.approvalsReviewer)||!settings.sandboxPolicy||!settings.approvalPolicy)fail('Native thread defaults are unavailable.','native_queue_unsupported',409);
  return {cwd,options:{executionHostId:'local',collaborationMode:structuredClone(mode),serviceTier:settings.serviceTier??null,usePermissionSelection:true,permissionSelection:{kind:'server-default'}}};
}
module.exports={validateAdmission,nativeMessage,nativeDefaults,supportsQueueTarget};
