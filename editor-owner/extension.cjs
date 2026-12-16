const vscode=require('vscode'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');

exports.activate=async function(context){
  if(vscode.workspace?.isTrusted!==true)return;
  const resolve=()=>require('./installation-paths.cjs').installationPaths(context.extensionPath);
  let location=resolve();
  const output=vscode.window.createOutputChannel('Codex Phone Control');context.subscriptions.push(output);
  async function configure(){
    location=resolve();if(location.updating)return;const {payload:install,runtime}=location;
    const extension=vscode.extensions.getExtension('openai.chatgpt');if(!extension)return;
    const properties=extension.packageJSON.contributes?.configuration?.properties;
    const groups=Array.isArray(extension.packageJSON.contributes?.configuration)?extension.packageJSON.contributes.configuration:null;
    if(!properties?.['chatgpt.cliExecutable'] && !groups?.some(g=>g.properties?.['chatgpt.cliExecutable'])){output.appendLine('This Codex version does not expose a CLI override. Existing chats are preserved.');return;}
    let native;try{native=require('./executable-discovery.cjs').discoverNativeCli(extension.extensionPath).path;}catch(error){output.appendLine(error.message);return;}
    const version=crypto.createHash('sha256').update(extension.extensionPath).digest('hex').slice(0,16);
    const dir=path.join(runtime,'native-adapters',version+'-'+path.basename(location.payload));fs.mkdirSync(dir,{recursive:true});
    const executable=path.join(dir,'codex-owner.exe');
    if(!fs.existsSync(executable))fs.copyFileSync(path.join(install,'bin/codex-owner.exe'),executable);
    fs.writeFileSync(path.join(dir,'launcher.json'),JSON.stringify({node:path.join(install,'bin/node.exe'),script:path.join(install,'src/owner-proxy.mjs'),nativeCli:native,...(location.id?{dataRoot:runtime,installationRoot:location.root,installationId:location.id}:{})}));
    const settings=vscode.workspace.getConfiguration('chatgpt'),current=settings.get('cliExecutable');
    // The dedicated Bridge editor already uses the shared native backend.
    if(current && path.basename(current).toLowerCase()==='codex-bridge.exe')return;
    if(current!==executable&&!require('./settings-ownership.cjs').prepareOverride(runtime,settings.inspect('cliExecutable')?.globalValue,executable,path.join(path.dirname(path.dirname(context.globalStorageUri.fsPath)),'settings.json'))){output.appendLine('A later user CLI setting was preserved. Repair the Bridge connection explicitly if desired.');return;}
    if(current!==executable)await settings.update('cliExecutable',executable,vscode.ConfigurationTarget.Global);
    output.appendLine('Native connection configured for Codex '+extension.packageJSON.version+'. Active work is preserved.');
  }
  await configure();
  if(location.id){const watcher=fs.watch(location.root,(_event,name)=>{if(String(name)==='installation.json')configure().catch(()=>output.appendLine('Bridge update observation needs review; active sessions were preserved.'));});context.subscriptions.push({dispose:()=>watcher.close()});}
  context.subscriptions.push(vscode.extensions.onDidChange(()=>configure().catch(e=>output.appendLine(e.message))));
};
