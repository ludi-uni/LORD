// Test double for `codex app-server --stdio` (no network, no model, no credentials).
// Behaviour comes from CODEX_HOME/fake-scenario.json; every method called is appended to calls.log.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const home=process.env.CODEX_HOME,scenario=JSON.parse(fs.readFileSync(path.join(home,'fake-scenario.json'),'utf8'));
const argv=process.argv.slice(2),edit=argv.some(a=>a.includes('lord_public_edit')),profile=edit?'lord_public_edit':'lordl1';
const out=x=>process.stdout.write(JSON.stringify(x)+'\n');
const rl=readline.createInterface({input:process.stdin});
rl.on('line',line=>{
  const m=JSON.parse(line);if(m.id==null)return;
  fs.appendFileSync(path.join(home,'calls.log'),m.method+'\n');
  const ok=result=>out({id:m.id,result}),err=()=>out({id:m.id,error:{code:-32600,message:'rejected'}});
  switch(m.method){
    case 'initialize':return ok({userAgent:'fake'});
    case 'config/read':{
      const mcp=Object.fromEntries(Object.entries(scenario.mcp??{}).map(([n,v])=>[n,{...v,enabled:argv.includes(`mcp_servers.${n}.enabled=false`)?false:v.enabled}]));
      return ok({config:{windows:{sandbox:'mxc'},default_permissions:profile,approval_policy:'never',features:{shell_tool:true},mcp_servers:mcp,
        permissions:{[profile]:{filesystem:{glob_scan_max_depth:null,':minimal':'read',':workspace_roots':{'.':edit?'write':'read'}},network:{enabled:scenario.network===true}}}}});
    }
    case 'skills/list':return ok({data:[{cwd:m.params.cwds[0],skills:scenario.skills??[]}]});
    case 'account/read':return scenario.accountError?err():ok({account:scenario.account??null,requiresOpenaiAuth:true});
    case 'account/rateLimits/read':return scenario.limitsError?err():ok({rateLimits:{primary:{usedPercent:scenario.used??10,windowDurationMins:300},secondary:{usedPercent:5,windowDurationMins:10080},credits:scenario.credits??null}});
    default:return err();
  }
});
rl.on('close',()=>process.exit(0));
