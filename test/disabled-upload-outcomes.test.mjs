import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parse } from 'acorn';
import { imageDrafts } from '../public/attachments.js';

const gate = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b;}); return {promise,resolve,reject}; };
const disabled = () => Object.assign(new Error('Phone access disabled'), {status:503,code:'phone_access_disabled'});
function dom() {
  const nodes = new Map(), revoked = [];
  const create = () => ({children:[],dataset:{},hidden:false,append(...children){this.children.push(...children);},replaceChildren(){this.children=[];},setAttribute(){},addEventListener(){}});
  return {nodes,revoked,document:{createElement:create,getElementById(id){if(!nodes.has(id))nodes.set(id,create());return nodes.get(id);}},URL:{createObjectURL:()=> 'blob:synthetic-photo',revokeObjectURL:url=>revoked.push(url)}};
}
for(const code of ['phone_access_disabled','invalid_upload']) {
  test(`selected image outcome for ${code} preserves only recoverable disabled drafts`, async t=>{
    const d=dom(), held=gate(), releases=[];let uploads=0;
    const oldDocument=globalThis.document,oldURL=globalThis.URL;
    globalThis.document=d.document;globalThis.URL=d.URL;
    t.after(()=>{globalThis.document=oldDocument;globalThis.URL=oldURL;});
    const drafts=imageDrafts({upload:()=>{uploads++;return held.promise;},render(){},notice(){},release:async id=>releases.push(id)});
    const files=d.document.getElementById('image-files');files.files=[{type:'image/png',name:'synthetic.png'}];files.onchange();
    assert.equal(drafts.snapshot().length,1);assert.equal(drafts.snapshot()[0].preview,'blob:synthetic-photo');
    held.reject(Object.assign(new Error('Synthetic rejection'),{code}));await drafts.whenIdle();
    if(code==='phone_access_disabled') {
      assert.equal(drafts.snapshot().length,1,'Disabled access must not discard the selected local photo');
      assert.equal(drafts.snapshot()[0].preview,'blob:synthetic-photo');assert.deepEqual(d.revoked,[]);
      assert.equal(uploads,1);assert.deepEqual(releases,[]);
      d.document.getElementById('image-drafts').children[0].children[1].onclick();
      assert.equal(drafts.snapshot().length,0);assert.deepEqual(d.revoked,['blob:synthetic-photo']);assert.deepEqual(releases,[]);
    } else {assert.equal(drafts.snapshot().length,0);assert.deepEqual(d.revoked,['blob:synthetic-photo']);}
  });
}

function uploadFixture() {
  const source=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8'),tree=parse(source,{ecmaVersion:'latest',sourceType:'module'});
  const declaration=tree.body.flatMap(node=>node.type==='VariableDeclaration'?node.declarations:[]).find(node=>node.id.name==='attachments');
  const callback=declaration.init.arguments[0].properties.find(node=>node.key.name==='upload').value;
  const proof=gate(), entered=gate();let fetches=0,sends=0,latched=0;
  const context=vm.createContext({Uint8Array,state:{},socket:null,deviceIdentity:{proof:()=>{entered.resolve();return proof.promise;}},
    fetch:async()=>{fetches++;return {ok:false,status:503,json:async()=>({error:'Disabled',code:'phone_access_disabled'})};},
    requirePhoneAccess(){if(context.state.phoneAccessDisabled)throw disabled();},showPhoneDisabled(){latched++;context.state.phoneAccessDisabled=true;},
    AbortController,setTimeout,clearTimeout});
  vm.runInContext(tree.body.filter(node=>node.type==='FunctionDeclaration').map(node=>source.slice(node.start,node.end)).join('\n'),context);
  // Use the real helper when the production object delegates to one; old inline callback remains executable.
  context.uploadUnderTest=vm.runInContext(callback.type==='Identifier'?callback.name:'('+source.slice(callback.start,callback.end)+')',context);
  context.showPhoneDisabled=()=>{latched++;context.state.phoneAccessDisabled=true;};
  return {context,proof,entered,file:{type:'image/png',arrayBuffer:async()=>new ArrayBuffer(1)},get fetches(){return fetches;},get sends(){return sends;},get latched(){return latched;},readySocket(){context.socket={ready:true,request:async()=>{sends++;return {id:'unexpected'};}};}};
}
for(const socket of [false,true])test(`late upload proof after disable cannot use ${socket?'socket':'HTTP'}`,async()=>{
  const f=uploadFixture();if(socket)f.readySocket();const uploading=f.context.uploadUnderTest(f.file);await f.entered.promise;
  f.context.state.phoneAccessDisabled=true;f.proof.resolve(null);
  await assert.rejects(uploading,error=>error.code==='phone_access_disabled');assert.equal(f.fetches,0);assert.equal(f.sends,0);
});
test('structured upload disable response retains code and latches operator recovery',async()=>{
  const f=uploadFixture();f.proof.resolve(null);
  await assert.rejects(f.context.uploadUnderTest(f.file),error=>error.code==='phone_access_disabled');assert.equal(f.latched,1);
});
