import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Core} from '../g2/core.mjs';
import {devTrustedService,terms} from './trusted-bgdesk-dev.mjs';
import {managedFixture} from './trusted-bgdesk-host.mjs';
import {runApprovedFixture} from './trusted-bgdesk-run.mjs';

const root=path.join(process.env.LOCALAPPDATA,'LORD','development','trusted-gui');
const core=new Core(root),s=devTrustedService(core);
const skill={text:fs.readFileSync(new URL('./trusted-skills/background-computer-use/SKILL.md',import.meta.url),'utf8'),sha256:'3a0650e7c69ac9ae48a3deb5fdecf3d37a0b8af050ea3f99934fafc42709727a'};
try{
  const [command,id,zip]=process.argv.slice(2);
  switch(command){
    case 'status':console.log(JSON.stringify({enabled:s.enabled(),active:!!core.q('select a from slot'),terms}));break;
    case 'enable':s.enable();break;
    case 'disable':s.disable();break;
    case 'approve':console.log(s.approve());break;
    case 'preflight':{
      const {runTrustedCodex}=await import('./trusted-bgdesk-codex.mjs');
      const dir=fs.mkdtempSync(path.join(root,'preflight-')),cwd=path.join(dir,'workspace'),proofRoot=path.join(dir,'proof');
      const home=path.join(dir,'home');for(const folder of [cwd,proofRoot,home])fs.mkdirSync(folder);
      console.log(JSON.stringify(await runTrustedCodex({cwd,proofRoot,home,deadline:Date.now()+60000,preflightOnly:true,onTool:()=>{throw Error('preflight is read-only')},signal:new AbortController().signal,skill})));break;
    }
    case 'run':{
      assert.ok(id&&path.isAbsolute(zip),'approved run ID and pinned release archive path required');
      const {runTrustedCodex}=await import('./trusted-bgdesk-codex.mjs');
      const r=await runApprovedFixture({service:s,id,root,skill,adapter:runTrustedCodex,fixture:({guard})=>managedFixture({zip,guard})});
      console.log(JSON.stringify(r));break;
    }
    default:throw Error('Choose status, preflight, enable, approve, run or disable');
  }
}catch(e){console.error(e.message);process.exitCode=1}finally{core.db.close()}
