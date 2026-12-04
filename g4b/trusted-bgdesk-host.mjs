import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const exec=promisify(execFile);
const local=(file)=>fileURLToPath(new URL(file,import.meta.url));
export function managedFixture({zip,guard}){
  const runtime=path.join(process.env.LOCALAPPDATA,'LORD/poc/BgDesk-2.0.0');
  const exe=path.join(runtime,'bgdesk.exe');
  const powershell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const python=path.join(process.env.LOCALAPPDATA,'Microsoft/WindowsApps/PythonSoftwareFoundation.Python.3.12_qbz5n2kfra8p0/python.exe');
  const invoke=async (...args)=>(await exec(exe,args,{windowsHide:true,timeout:22000,maxBuffer:65536})).stdout;
  const status=async()=>JSON.parse(await invoke('status'));
  let host=0,hostProcess,session=0,child,lines,closed,starting=false,opened=false;
  async function request(op){
    assert.ok(child&&child.exitCode===null&&!child.stdin.destroyed,'broker unavailable');
    child.stdin.write(JSON.stringify({op})+'\n');
    let timer;
    try{
      const next=await Promise.race([lines.next(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture response unknown')),16000)})]);
      assert.ok(!next.done&&next.value.length<15*1024*1024,'fixture response unavailable');
      const r=JSON.parse(next.value);assert.ok(r.ok===true,'fixture denied '+op+' at '+(Number(r.location)||0)+' ('+String(r.kind??'unknown').slice(0,40)+')');return r;
    }finally{clearTimeout(timer)}
  }
  return {
    async open(){
      guard();
      assert.ok(fs.existsSync(zip),'pinned release archive unavailable');
      await exec(powershell,['-NoProfile','-NonInteractive','-File',local('./trusted-bgdesk-integrity.ps1'),'-Zip',zip,'-Runtime',runtime],{windowsHide:true,timeout:40000,env:{...process.env,PSModulePath:path.join(path.dirname(powershell),'Modules')}});
      const prev=await status();assert.ok(prev.childSessionsEnabled===true&&!prev.hostAlive&&!prev.agentReachable,'dedicated stopped backend required');
      guard();starting=true;
      // Directly own the pinned upstream host. Its named mutex rejects competing launches.
      hostProcess=spawn(path.join(runtime,'bgdeskw.exe'),['host','6360','3228'],{windowsHide:true,stdio:'ignore'});
      await once(hostProcess,'spawn');hostProcess.unref();host=hostProcess.pid;
      const until=Date.now()+22000;
      while(true){
        guard();assert.ok(hostProcess.exitCode===null&&Date.now()<until,'owned host unavailable');
        const s=await status();
        if(s.hostAlive&&s.host.pid===host){
          assert.ok(!['credentials','error','disconnected'].includes(s.host.state),'host needs local attention');
          if(s.agentReachable&&s.host.state==='logged-in'){
            const p=JSON.parse(await invoke('call','ping'));
            assert.ok(p.ok&&p.layers?.length===0&&p.session!==s.host.parentSession,'dedicated child not confirmed');
            session=p.session;break;
          }
        }
        await new Promise(resolve=>setTimeout(resolve,180));
      }
      guard();
      child=spawn(python,['-E','-P',local('./trusted-bgdesk-fixture.py'),'--host-pid',String(host)],{stdio:['pipe','pipe','ignore'],windowsHide:true});
      closed=once(child,'close');closed.catch(()=>{});child.stdin.on('error',()=>{});
      lines=readline.createInterface({input:child.stdout})[Symbol.asyncIterator]();
      await request('open');opened=true;
    },
    async call(op){
      guard();assert.ok(opened&&['mark','observe'].includes(op));
      if(op==='observe'){
        const frame=await request('observe');
        // Only the two previously qualified synthetic images may leave this broker.
        const expected=frame.marked?'6d4050daa78381b2ca711224cc2923e54f9a35835cf96e2537e4e175dc53db54':'2539ab8f3503b2bc829db6e9b7c964239bb7f0ac5f08f2b13f4dead61ae2e644';
        assert.equal(createHash('sha256').update(Buffer.from(frame.png,'base64')).digest('hex'),expected,'unqualified synthetic image');
        return frame;
      }
      for(const step of ['focus','type','confirm']){guard();await request(step)}
      return {ok:true};
    },
    async close(){
      let ok=true,issue='';
      if(child){try{if(opened)await request('close');else ok=false}catch(e){issue=e.message;ok=false}
        child.stdin.end();let timer;try{await Promise.race([closed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error()),12000)})])}catch{ok=false}finally{clearTimeout(timer)}
      }
      if(!starting)return ok;
      if(!host||!hostProcess||hostProcess.exitCode!==null)return false;
      const s=await status();if(!s.hostAlive||s.host.pid!==host||!s.agentReachable)return false;
      const p=JSON.parse(await invoke('call','ping'));
      if(!p.ok||p.session!==session||p.layers?.length!==0)return false;
      await invoke('down');const after=await status();
      if(issue)throw Error(issue);
      return ok&&!after.hostAlive&&!after.agentReachable;
    }
  };
}
