import {registerProjectWorkspaceApi} from './project-workspace.mjs';
import {createDesktopSettings,registerDesktopApi,windowsCommand} from './desktop-settings.mjs';
import path from 'node:path';
import {ConsultationFailure} from './consultation-receipt.mjs';
import {ApprovalRefused} from './approval-readiness.mjs';
import {registerOrchestrationApi} from './project-orchestration.mjs';
import {cloudflareAccess} from './access-auth.mjs';
import {readRequestUi} from './request-ui-files.mjs';
import {Hono} from 'hono';import {serve} from '@hono/node-server';import {serveStatic} from '@hono/node-server/serve-static';import {streamSSE} from 'hono/streaming';import {bodyLimit} from 'hono/body-limit';import {randomBytes,timingSafeEqual} from 'node:crypto';import {fileURLToPath,pathToFileURL} from 'node:url';import {service} from './core-api.mjs';import {registerReadApi} from './read-api.mjs';
export function appFor(origin,code,core,{requestUiRoot,access,pairing,localWithoutPairing=false}={}){if(localWithoutPairing&&(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)||new URL(origin).port==='4796'||access||pairing))throw Error('Pairing bypass requires the non-production loopback listener');const a=new Hono(),cookieName=core.workspaceOffline?'lord_r1_demo':origin==='http://localhost:4796'?'lord_b2':'lord',session=randomBytes(32).toString('hex');let paired=false,misses=0;a.use('*',async(c,next)=>{await next();for(const [k,v] of Object.entries({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}))c.header(k,v)});
a.use('*',async(c,next)=>{const unsafe=c.req.method!=='GET';if(c.req.header('host')!==new URL(origin).host||(unsafe&&(c.req.header('origin')!==origin||!c.req.header('content-type')?.startsWith('application/json'))))return c.text('Forbidden',403);if(access){
  const token=c.req.header('Cf-Access-Jwt-Assertion');
  // Keep the verified assertion's expiry with this request for long-lived event streams.
  let current=null;
  if(access.origin===origin){
    if(access.authorize)current=await access.authorize(token);
    else if(await access.authenticate(token))current=()=>access.authenticate(token);
  }
  if(!current){
    c.header('X-LORD-Auth','access-required');
    return c.text('Cloudflare Access による所有者の認証を確認できませんでした。LORD の公開URLをブラウザーで開き直し、ログイン状態を確認してください。',403);
  }
  c.set('accessCurrent',current);
}
await next();});a.use('/api/*',bodyLimit({maxSize:core.normalDialog?147456:8192}));if(!access&&!localWithoutPairing)a.post('/api/pair',async c=>{const v=(await c.req.json()).code;if(paired||misses++>=10||typeof v!=='string'||Buffer.byteLength(v)!==Buffer.byteLength(code)||!timingSafeEqual(Buffer.from(v),Buffer.from(code)))return c.text('Forbidden',403);paired=true;c.header('Set-Cookie',`${cookieName}=${session}; HttpOnly; SameSite=Strict; Path=/api`);if(pairing)c.header('Set-Cookie',`${cookieName}_device=${pairing.issue()}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${pairing.maxAge}`,{append:true});return c.json({ok:true,remembered:!!pairing})});a.use('/api/*',async(c,next)=>{const jar=c.req.header('cookie')?.split('; ')??[];if(!access&&!localWithoutPairing&&(!paired||!jar.includes(cookieName+'='+session))&&!(pairing&&pairing.verify(jar.find(x=>x.startsWith(cookieName+'_device='))?.slice(cookieName.length+8)))){
  c.header('X-LORD-Auth','pairing-required');
  return c.text('Unauthorized',401);
};await next()});if(core.desktop&&(localWithoutPairing&&!core.desktop.accessOrigin||access&&access.origin===origin&&core.desktop.accessOrigin===origin))registerDesktopApi(a,core.desktop);if(core.projectOrchestration)registerOrchestrationApi(a,core.projectOrchestration);if(core.projectWorkspace)registerProjectWorkspaceApi(a,core.projectWorkspace);if(core.readModel)registerReadApi(a,core.readModel);if(core.workspaceRequest){const api=core.workspaceRequest;a.post('/api/workspace-requests/:id/resume-plan',async c=>{const b=await c.req.json();if(!b||!['resumeFrom','dialogId,resumeFrom'].includes(Object.keys(b).sort().join(',')))return c.text('Invalid request',400);return c.json(api.resumePlan(c.req.param('id'),b));});a.get('/api/workspace-requests/:id/saved-specification',c=>{
  const q=c.req.query(),keys=Object.keys(q).sort().join(',');
  if(!(keys===''||keys==='choices'&&q.choices==='1'||keys==='dialogId,revision'&&/^[a-f0-9-]{36}$/.test(q.dialogId)&&/^[1-9][0-9]*$/.test(q.revision)&&Number.isSafeInteger(Number(q.revision))))return c.text('Invalid request',400);
  return c.json(api.savedSpecification(c.req.param('id'),{choices:q.choices==='1',dialogId:q.dialogId,revision:q.revision===undefined?undefined:Number(q.revision)}));
});a.get('/api/workspace-requests/:id/delivered-specification',c=>c.json(api.deliveredSpecification(c.req.param('id'))));a.get('/api/workspace-requests/:id',c=>c.json(api.view(c.req.param('id'))));for(const op of ['plan','approve'])a.post('/api/workspace-requests/:id/'+op,async c=>{const b=await c.req.json();if(!b||!(op==='plan'?['mode,revision','dialogId,mode,revision','deliverySource,mode,revision','deliverySource,dialogId,mode,revision'].includes(Object.keys(b).sort().join(',')):['digest','digest,retainedChangesDigest'].includes(Object.keys(b).sort().join(','))))return c.text('Invalid request',400);return c.json(api[op](c.req.param('id'),b));});}if(core.uiCapabilities)a.get('/api/ui-capabilities',c=>c.json(core.uiCapabilities()));if(core.interruptedWork?.release)a.post('/api/workspace-requests/:id/release-local-slot',async c=>{
  const id=c.req.param('id'),body=await c.req.json();
  if(!/^req-[a-f0-9-]{36}$/.test(id)||!body||Object.keys(body).join(',')!=='digest'||typeof body.digest!=='string'||!/^[a-f0-9]{64}$/.test(body.digest))return c.text('Invalid request',400);
  return c.json(core.interruptedWork.release(id,body));
});if(core.interruptedWork)a.post('/api/workspace/recheck-stop',async c=>{const b=await c.req.json();if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).length)return c.text('Invalid request',400);return c.json({report:core.interruptedWork.recover()})});if(core.connectionSetup){const setup=core.connectionSetup,empty=b=>b&&typeof b==='object'&&!Array.isArray(b)&&!Object.keys(b).length;a.get('/api/connection/setup',c=>c.json(setup.view()));a.post('/api/connection/:op',async c=>{const op=c.req.param('op'),b=await c.req.json();if(op==='spend')return c.json(setup.confirmSpend(b));if(op==='funding')return c.json(setup.selectFunding(b));if(!['prepare','login','check'].includes(op)||!empty(b))return c.text('Invalid request',400);return c.json(op==='prepare'?setup.prepare():op==='login'?await setup.openLogin():await setup.check())});}if(core.recoverPlan)a.post('/api/projects/:id/recover',async c=>c.json(core.recoverPlan(c.req.param('id'),await c.req.json())));if(core.approvalReadiness)a.post('/api/projects/:id/readiness',async c=>c.json(core.approvalReadiness(c.req.param('id'),await c.req.json())));if(core.workspaceQualification){if(core.workspaceQualification.readiness)a.post('/api/workspace/readiness',async c=>c.json(core.workspaceQualification.readiness(await c.req.json())));a.post('/api/workspace/review',async c=>{const x=await c.req.json();if(Object.keys(x).length)return c.text('Forbidden',403);return c.json(core.workspaceQualification.preview())});a.post('/api/workspace/approve',async c=>c.json(core.workspaceQualification.approve(await c.req.json())))}if(core.dialogs){a.get('/api/dialogs',c=>c.json(core.dialogs.list()));a.post('/api/dialogs',c=>c.json(core.dialogs.create()));a.post('/api/dialogs/:id/turn',async c=>{
  const id=c.req.param('id'),body=await c.req.json();
  const mark=outcome=>{
    if(typeof body?.request==='string'&&/^[0-9a-f-]{36}$/.test(body.request))
      c.header('X-LORD-Consultation',outcome+' '+body.request);
  };
  try{
    const result=await core.dialogs.turn(id,body);
    if(result?.id===id)mark('recorded');
    return c.json(result);
  }catch(error){
    mark(error instanceof ConsultationFailure?error.outcome:'unknown');
    return c.json({error:'相談の送信記録を確認してください。'},409);
  }
});for(const op of ['edit','handoff',...(core.dialogs.fork?['fork']:[]),...(core.dialogs.carry?['carry']:[])])a.post('/api/dialogs/:id/'+op,async c=>c.json(await core.dialogs[op](c.req.param('id'),await c.req.json())))}a.post('/api/spec/proposal',async c=>c.json(core.propose(await c.req.json())));a.get('/api/state',c=>c.json(core.state()));a.post('/api/projects',async c=>c.json(core.save(await c.req.json())));a.put('/api/projects/:id',async c=>c.json(core.save(await c.req.json(),c.req.param('id'))));a.post('/api/projects/:id/approve',async c=>c.json(core.approve(c.req.param('id'),await c.req.json())));a.post('/api/projects/:id/ack',c=>c.json(core.acknowledge(c.req.param('id'))));if(core.recheck)a.post('/api/projects/:id/recheck',async c=>{const b=await c.req.json();if(Object.keys(b).length)return c.text('Forbidden',403);return c.json(core.recheck(c.req.param('id')))});if(core.holdReview)a.get('/api/projects/:id/hold',c=>c.json(core.holdReview(c.req.param('id'))));a.get('/api/projects/:id/delivery',c=>c.json(core.delivery(c.req.param('id'))));a.get('/api/events',c=>streamSSE(c,async stream=>{const current=c.get('accessCurrent');let last;while(!stream.aborted&&(!current||await current())){const now=JSON.stringify(core.state());if(now!==last){await stream.writeSSE({event:'state',data:now});last=now}await stream.sleep(500)}}));// The request desk is the only browser entry point. Historical cores without a read
// model keep their API contract and cannot render a functional request desk.
const deskRoot=requestUiRoot??fileURLToPath(new URL('./request-ui-dist/',import.meta.url));
const apiOnly=c=>c.text('このモードは API 専用です。Windows の通常利用では LORD-start.cmd で依頼デスクを開いてください。',410);
for(const route of ['/','/index.html','/request-ui'])a.get(route,c=>core.readModel?c.redirect('/request-ui/'+new URL(c.req.url).search,302):apiOnly(c));
if(core.readModel){
  for(const route of ['/request-ui/','/request-ui/index.html'])a.get(route,c=>{
    const entry=readRequestUi(deskRoot);
    return entry.issue?c.text(entry.issue,503):c.html(entry.html);
  });
  a.use('/request-ui/assets/*',serveStatic({root:deskRoot,rewriteRequestPath:p=>p.replace(/^\/request-ui\//,'/')}));
}else a.get('/request-ui/*',apiOnly);
a.onError((error,c)=>{
  if(error instanceof ApprovalRefused)c.header('X-LORD-Approval','refused-before-dispatch');
  return c.json({error:'契約・状態・入力が一致しません。再読込して確認してください。'},409);
});return a}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const mode=process.env.LORD_MODE??'DEMO',b2=mode==='LIMITED_LIVE'&&process.env.LORD_G7B2==='1';
  const port=b2?4796:mode==='LIMITED_LIVE'&&process.env.LORD_G6F==='1'?4794:
    mode==='LOCAL'&&process.env.LORD_FIXTURE_PORT?Number(process.env.LORD_FIXTURE_PORT):4786;
  if(port===4796&&!b2)throw Error('4796 は本番専用です。ローカルの通常利用には LORD-start.cmd を使ってください。');
  if(b2&&process.env.LORD_AUTH_MODE!=='access')throw Error('本番4796には LORD_AUTH_MODE=access が必要です。データベースは開いていません。');
  const authMode=process.env.LORD_AUTH_MODE??'pair';
  if(!['access','pair'].includes(authMode))throw Error('LORD_AUTH_MODE には access または pair を指定してください。');
  let access=null;
  if(authMode==='access'){
    try{
      access=cloudflareAccess({origin:process.env.LORD_ACCESS_ORIGIN,team:process.env.LORD_ACCESS_TEAM,
        audience:process.env.LORD_ACCESS_AUD,ownerSubject:process.env.LORD_ACCESS_OWNER_SUB});
    }catch{throw Error('Cloudflare Access の起動設定を確認してください。データベースは開いていません。');}
  }
  const localOrigin=`http://${(b2||port===4794)?'localhost':'127.0.0.1'}:${port}`;
  const origin=access?.origin??localOrigin;
  const orchestrationFactory=b2?await (await import('./orchestration-connections.mjs')).loadOrchestrationFactory(
    process.env.LOCALAPPDATA?path.join(process.env.LOCALAPPDATA,'LORD'):undefined):null;
  // Only the validated Access owner may manage the production host. Keep
  // preferences and the startup shortcut separate from the loopback instance.
  const desktopFactory=b2&&access&&process.platform==='win32'&&process.env.LOCALAPPDATA
    ?db=>createDesktopSettings({db,root:path.join(process.env.LOCALAPPDATA,'LORD'),port,accessOrigin:origin,
      standard:process.env.LORD_G7B3!=='1'&&!process.env.LORD_ORCHESTRATION_REGISTRATION&&!process.env.LORD_PROJECTS_ROOT})
    :null;
  const core=b2?(await import('./pure-live.mjs')).b2Service({orchestrationFactory,desktopFactory}):mode==='LIMITED_LIVE'?
    (await import('./live-store.mjs')).liveService():service({mode,location:process.env.LORD_DATA_DIR});
  const code=access?null:randomBytes(16).toString('hex'),app=appFor(origin,code,core,{access});
  serve({hostname:'127.0.0.1',port,fetch:app.fetch},()=>{
    core.desktop?.start();
    core.projectOrchestration?.recoverInterrupted();
    // Best effort at start-up; the next Devin call repeats it before sending.
    if(b2)void import('./orchestration-cli.mjs').then(cli=>cli.releaseInterruptedCli())
      .then(({remaining})=>{if(remaining)console.error('中断した Devin 呼び出しの後片付けが '+remaining+' 件残っています。');})
      .catch(()=>console.error('中断した Devin 呼び出しの後片付けを確認できませんでした。'));
    console.log(access?origin+'  Cloudflare Access':origin+'  一回限りのペアリングコード: '+code);
    if(core.desktop&&process.argv[2]==='--startup-browser'){
      void windowsCommand('OpenAccess',[origin]).catch(()=>console.error('LORD の公開 URL を開けませんでした。'));
    }
  });
}
