'use strict';

// Only the host selects the module graph and the observations. Project code is
// transformed as text and runs only in the isolated Chromium page.
const {readFileSync}=require('node:fs');
const {chromium}=require('./playwright-core');
const {babelTransform}=require('./babel.cjs');
const origin='https://project-runs.invalid';
const now=Date.UTC(2026,0,1,3);
const order=['future','expired','invalid','non-draft','held','links','ticking','transition'];
const source=file=>readFileSync(file,'utf8');
const runs=[['draft',now+5000],['draft',now-120000],['draft',null],
  ['running',now+90000],['completed',null],['held',now+5000]].map(([state,due],i)=>({
    state,due,createdAt:now-180000,id:'run-'+i,taskPreview:'確認 '+i,projectId:'demo',projectName:'テスト'
  }));

function browserBundle(){
  const modules={
    react:source('/cache/react.js'),'react-dom':source('/cache/react-dom.js'),
    'react-dom/client':source('/cache/react-dom-client.js'),scheduler:source('/cache/scheduler.js')
  };
  function add(dir,name){
    const file=dir+'/'+name;
    modules['./'+name]=babelTransform(source(file),file,false,[],{jsx:'react'}).code;
  }
  for(const file of ['expiry-time.mjs','project-run-list.jsx'])add('/src/g6a/request-ui',file);
  for(const file of ['client.mjs','delivery-status.jsx','expiry-countdown.jsx',
    'orchestration-status.mjs','project-run-route.mjs','project-session.mjs'])add('/cache',file);
  const definitions = Object.entries(modules).map(([id, body]) =>
    'modules[' + JSON.stringify(id) + ']=function(module,exports,require){\n' + body + '\n};').join('\n');
  return `(() => {
    'use strict';
    const modules=Object.create(null),loaded=Object.create(null);
    ${definitions}
    function require(id){
      if(Object.prototype.hasOwnProperty.call(loaded,id))return loaded[id].exports;
      const factory=modules[id];
      if(typeof factory!=='function')throw new Error('fixed-module-map-miss');
      const module={exports:{}};
      loaded[id]=module;
      factory(module,module.exports,require);
      return module.exports;
    }
    const React=require('react');
    const {createRoot}=require('react-dom/client');
    const {ProjectRunList}=require('./project-run-list.jsx');
    createRoot(document.getElementById('app')).render(React.createElement(ProjectRunList,{
      offset:0,search:'',refresh:0,setOffset:()=>{},openRun:event=>event.preventDefault()
    }));
  })();`;
}

async function sample(page){
  return page.locator('.project-run-list .line').evaluateAll(rows=>rows.map(row=>{
    const timer=row.querySelector('[role=timer]'),link=row.querySelector('a');
    const label=row.querySelector('strong'),held=row.querySelector('[data-status=held]');
    const visible=node=>node?.checkVisibility({opacityProperty:true,visibilityProperty:true})&&
      node.getBoundingClientRect().width>0&&node.getBoundingClientRect().height>0;
    return {
      label:visible(label)?label.innerText:null,
      timer:visible(timer)?timer.innerText:null,timers:row.querySelectorAll('[role=timer]').length,
      held:visible(held)&&held.innerText.includes('保留'),
      href:visible(link)?link.getAttribute('href'):null,title:link?.innerText
    };
  }));
}

async function run(){
  const script=browserBundle(),style=source('/cache/style.css');
  const html='<!doctype html><html lang="ja"><meta charset="utf-8"><style>'+style+
    '</style><main><div id="app"></div></main><script src="/app.js"></script></html>';
  const checks=[];
  const observe=(id,pass)=>checks.push({id,pass:pass===true});
  let browser,context;
  try{
    browser=await chromium.launch({headless:true,executablePath:'/usr/lib/chromium/chromium',args:['--disable-dev-shm-usage','--disable-background-networking','--disable-sync','--disable-component-update','--no-pings','--host-resolver-rules=MAP * ~NOTFOUND']});
    context=await browser.newContext({locale:'ja-JP',serviceWorkers:'block',offline:true,
      viewport:{width:960,height:640},deviceScaleFactor:1,timezoneId:'Asia/Tokyo',colorScheme:'dark',reducedMotion:'reduce'});
    const expected=new Map([
      [origin+'/',['text/html',html]],
      [origin+'/app.js',['text/javascript',script]],
      [origin+'/api/orchestration/runs?offset=0',['application/json',JSON.stringify({runs,total:runs.length})]]
    ]);
    let unexpected=false,pages=0;
    if((await context.cookies()).length)throw new Error('unexpected-initial-cookie');
    context.on('page',()=>pages++);
    await context.route('**/*',route=>{
      const request=route.request(),response=expected.get(request.url());
      if(request.method()!=='GET'||!response){unexpected=true;return route.abort();}
      expected.delete(request.url());
      return route.fulfill({status:200,body:response[1],contentType:response[0]+'; charset=utf-8',headers:{
        'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:"
      }});
    });
    const page=await context.newPage();
    page.on('pageerror',()=>{unexpected=true;});
    page.setDefaultTimeout(5000);
    await page.clock.install({time:now-60000});
    await page.goto(origin+'/');
    await page.locator('.project-run-list .line').nth(runs.length-1).waitFor();
    await page.clock.pauseAt(now);
    const first=await sample(page);
    const [future,expired,invalid,running,completed,held]=first;
    observe('future',future.label==='承認待ち'&&future.timers===1&&future.timer==='（残り 5秒）');
    observe('expired',expired.label==='期限切れ'&&expired.timers===0);
    observe('invalid',invalid.label==='期限を確認できません'&&invalid.timers===0);
    observe('non-draft',running.label==='実行中'&&completed.label==='完了'&&!running.timers&&!completed.timers);
    observe('held',held.held&&!held.timers);
    const links=rows=>rows.length===runs.length&&rows.every((row,i)=>
      row.href==='#project=demo&run='+runs[i].id&&row.title===runs[i].taskPreview);
    await page.clock.runFor(1100);
    const during=await sample(page);
    await page.clock.runFor(4000);
    const end=await sample(page);
    observe('links',links(first)&&links(during)&&links(end));
    observe('ticking',during[0]?.timer==='（残り 4秒）'&&during[0]?.timers===1);
    observe('transition',end[0]?.label==='期限切れ'&&end[0]?.timers===0&&
      JSON.stringify(first.slice(1))===JSON.stringify(end.slice(1)));
    if((await context.cookies()).length||unexpected||expected.size||pages!==1||
       context.pages().length!==1||page.url()!==origin+'/'||checks.length!==order.length||
       checks.some((c,i)=>c.id!==order[i]))throw new Error('fixture-incomplete');
  } finally {
    try { if(context)await context.close(); }
    finally {
      if(browser) {
        await browser.close();
        if(browser.isConnected())throw new Error('browser-teardown-unconfirmed');
      }
    }
  }
  // Emit only after both close operations have returned successfully.
  process.stdout.write(JSON.stringify({version:1,checks})+'\n');
  process.exitCode=checks.every(check=>check.pass)?0:1;
}

run().catch(()=>{process.exitCode=2;});
