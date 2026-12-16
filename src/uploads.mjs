import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {RUNTIME} from './config.mjs';
import {HttpError} from './journal.mjs';
import {isProtected,protectedPurpose} from './protected-storage.mjs';
let uploadCipher;
let uploadLifecycle;
export function configureUploadStorage(cipher,{lifecycle}={}){uploadCipher=cipher;uploadLifecycle=lifecycle;}


const root=path.join(RUNTIME,'uploads');
export const imageLimit=16*1024*1024;
export function imageMime(prefix){
  return prefix.length>=24 && prefix.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && prefix.toString('ascii',12,16)==='IHDR'?'image/png':prefix.length>=4 && prefix[0]===255 && prefix[1]===216 && prefix[2]===255?'image/jpeg':prefix.length>=20 && prefix.toString('ascii',0,4)==='RIFF' && prefix.toString('ascii',8,12)==='WEBP' && ['VP8 ','VP8L','VP8X'].includes(prefix.toString('ascii',12,16))?'image/webp':null;
}
export async function uploadImage(bytes,{owner}={}) {
  if(uploadLifecycle&&!owner)throw new HttpError(403,'A verified uploader is required.');
  if(!(bytes instanceof Uint8Array) || !bytes.length || bytes.length>imageLimit)throw new HttpError(413,'Choose an image up to 16 MB.');
  const prefix=Buffer.from(bytes);
  const mime=imageMime(prefix);
  if(!mime)throw new HttpError(415,'Choose a JPEG, PNG or WebP image.');
  await fs.mkdir(root,{recursive:true});
  const id=crypto.randomUUID(),file=path.join(root,id);
  const handle=await fs.open(file,'wx',0o600);
  try{await handle.writeFile(uploadCipher?uploadCipher.seal(bytes,protectedPurpose(file)):bytes);await handle.sync();}finally{await handle.close();}
  uploadLifecycle?.register(id,owner);
  return {id,mime};
}

// The editor channel carries upload IDs, not browser-selected paths or another
// copy of a large image. The trusted companion can load these native image
// attachments before queue admission. Native storage uses data URLs itself.
export async function readUploadedImage(id,{directory=root,cipher=uploadCipher,allowRemote=true}={}){
  if(typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))throw new HttpError(400,'Invalid image attachment.');
  if(uploadLifecycle&&path.resolve(directory).toLowerCase()===uploadLifecycle.directory.toLowerCase())uploadLifecycle.pin([id]);
  let base;try{base=await fs.realpath(directory);}catch{throw new HttpError(404,'An attached image is unavailable. Attach it again.');}
    let file;
    try{file=await fs.realpath(path.join(base,id));}catch{throw new HttpError(404,'An attached image is unavailable. Attach it again.');}
    const normalize=value=>process.platform==='win32'?value.toLowerCase():value;
    if(normalize(path.dirname(file))!==normalize(base))throw new HttpError(400,'Invalid image attachment.');
    let handle;
    try{
      handle=await fs.open(file,'r');const stat=await handle.stat();
      if(!stat.isFile())throw new HttpError(400,'Invalid image attachment.');
      if(stat.size<1||stat.size>imageLimit+1024)throw new HttpError(413,'Choose an image up to 16 MB.');
      // A file can grow after stat. Keep both the read and its memory bounded.
      const bytes=Buffer.alloc(stat.size+1);let length=0;
      while(length<bytes.length){const read=await handle.read(bytes,length,bytes.length-length,null);if(!read.bytesRead)break;length+=read.bytesRead;}
      if(length!==stat.size)throw new HttpError(409,'An attached image changed. Attach it again.');
      let data=bytes.subarray(0,length);
      if(isProtected(data)){
        if(cipher)data=cipher.open(data,protectedPurpose(file));
        else throw new HttpError(503,'Protected image requires the authenticated server image channel.');
      }else if(cipher)throw new HttpError(409,'Plaintext image downgrade refused.');
      if(data.length>imageLimit)throw new HttpError(413,'Choose an image up to 16 MB.');
      const mime=imageMime(data);
      if(!mime)throw new HttpError(415,'Choose a JPEG, PNG or WebP image.');

      return {bytes:data,mime};
    }catch(error){if(error instanceof HttpError)throw error;throw new HttpError(404,'An attached image is unavailable. Attach it again.');}
    finally{await handle?.close();}
}
export function checkAttachmentIds(ids) {
  if(!Array.isArray(ids)||ids.length>4||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)))throw new HttpError(400,'Invalid image attachments.');
  return [...ids];
}
export async function nativeImages(ids,options={}){
  checkAttachmentIds(ids);
  const images=[];for(const id of ids){const {bytes,mime}=await readUploadedImage(id,options);images.push({id,src:'data:'+mime+';base64,'+bytes.toString('base64')});}return images;
}
export async function messageInput(text,attachments=[]) {
  if(!Array.isArray(attachments) || attachments.length>4)throw new HttpError(400,'Attach up to four images.');
  const input=text.trim()?[{type:'text',text,text_elements:[]}]:[];
  for(const id of attachments){
    if(typeof id!=='string' || !/^[0-9a-f-]{36}$/.test(id))throw new HttpError(400,'Invalid image attachment.');
    const file=path.join(root,id);
    try{await fs.access(file);}catch{throw new HttpError(404,'An attached image is unavailable. Attach it again.');}
    if(uploadCipher){const [image]=await nativeImages([id]);input.push({type:'image',url:image.src});}
    else input.push({type:'localImage',path:file});
  }
  return input;
}
