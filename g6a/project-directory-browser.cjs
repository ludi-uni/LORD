'use strict';

// Trusted, fixed browser acceptance harness.  It deliberately reads candidate
// text only: transformed candidate modules are first evaluated in Chromium.
const {readFileSync} = require('node:fs');
const {chromium} = require('./playwright-core');
const {babelTransform} = require('./babel.cjs');

const candidateDirectory = '/src/g6a/request-ui';
const cacheDirectory = '/cache';
const origin = 'https://project-directory.invalid';
const orderKey = 'lord.request-ui.project-order.v1';
const checkIds = ['initial','other-key','other-area','clear','named','temporary','temporary-clear','storage-denied'];

function source(path) {
  return readFileSync(path, 'utf8');
}

function compile(name) {
  const file = candidateDirectory + '/' + name;
  return babelTransform(source(file), file, false, [], {jsx:'react'}).code;
}

function browserBundle() {
  const candidate = {
    './desk-navigation.mjs': compile('desk-navigation.mjs'),
    './project-directory.jsx': compile('project-directory.jsx')
  };
  const trusted = {
    react: source(cacheDirectory + '/react.js'),
    'react-dom': source(cacheDirectory + '/react-dom.js'),
    'react-dom/client': source(cacheDirectory + '/react-dom-client.js'),
    scheduler: source(cacheDirectory + '/scheduler.js')
  };
  const modules = {...trusted,...candidate};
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
    const {ProjectDirectory,useProjectOrder}=require('./project-directory.jsx');
    const projects=['alpha','beta','gamma'].map(id=>({id,name:'検証用 '+id,classification:'oss'}));
    function Screen(){
      return React.createElement(ProjectDirectory,{projects,classificationLabels:{oss:'公開用サンプル'},preferences:useProjectOrder(),query:'',setQuery:()=>{},open:()=>{}});
    }
    createRoot(document.getElementById('app')).render(React.createElement(Screen));
  })();`;
}

function fixtureStorage(key) {
  let data=JSON.stringify({pinned:['alpha'],recent:['beta']});
  let writable=true;
  let blocked=false;
  const storage={
    getItem(name){return name===key?data:null;},
    setItem(name,value){
      if(!writable)throw new DOMException('write failed','QuotaExceededError');
      if(name===key)data=String(value);
    }
  };
  Object.defineProperty(window,'localStorage',{configurable:true,get(){
    if(blocked)throw new DOMException('synthetic blocked storage','SecurityError');
    return storage;
  }});
  const channel=new BroadcastChannel('directory-acceptance');
  channel.onmessage=({data:kind})=>{
    if(kind==='temporary')writable=false;
    else {
      const event=new Event('storage');
      data=kind==='named'?JSON.stringify({pinned:['gamma'],recent:[]}):null;
      Object.assign(event,{key:kind==='other-key'?'unrelated':kind==='named'?key:null,storageArea:kind==='other-area'?{}:storage});
      blocked=kind==='storage-denied';
      try { window.dispatchEvent(event); } finally { blocked=false; }
    }
    requestAnimationFrame(()=>requestAnimationFrame(()=>channel.postMessage('ack:'+kind)));
  };
}

function pageHtml(style) {
  return '<!doctype html><html lang="ja"><meta charset="utf-8"><style>'+style+
    '</style><main><div id="app"></div></main><script src="/app.js"></script></html>';
}

async function run() {
  const script=browserBundle();
  const style=source(cacheDirectory + '/style.css');
  let browser;
  let context;
  const checks=[];
  try {
    browser=await chromium.launch({headless:true,executablePath:'/usr/lib/chromium/chromium',args:['--disable-dev-shm-usage','--disable-background-networking','--disable-sync','--disable-component-update','--no-pings','--host-resolver-rules=MAP * ~NOTFOUND']});
    context=await browser.newContext({locale:'ja-JP',serviceWorkers:'block',offline:true,
      viewport:{width:960,height:640},deviceScaleFactor:1,timezoneId:'Asia/Tokyo',colorScheme:'dark',reducedMotion:'reduce'});
    const expected=new Map([
      [origin+'/',['text/html',pageHtml(style)]],
      [origin+'/app.js',['text/javascript',script]],
      [origin+'/peer',['text/html','<!doctype html><title>fixture</title>']]
    ]);
    if((await context.cookies()).length)throw new Error('unexpected-initial-cookie');
    let unexpected=false,pages=0;
    context.on('page',()=>pages++);
    await context.route('**/*',route=>{
      const request=route.request();
      const response=expected.get(request.url());
      if(request.method()!=='GET'||!response){unexpected=true;return route.abort();}
      expected.delete(request.url());
      return route.fulfill({status:200,body:response[1],contentType:response[0]+'; charset=utf-8',headers:{
        'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'none'; img-src data:"
      }});
    });
    const page=await context.newPage();
    const peer=await context.newPage();
    const errors=[];
    page.on('pageerror',()=>errors.push(true));
    peer.on('pageerror',()=>errors.push(true));
    page.setDefaultTimeout(5000);
    await page.addInitScript(fixtureStorage,orderKey);
    await peer.goto(origin+'/peer');
    await peer.evaluate(()=>{window.__directorySender=new BroadcastChannel('directory-acceptance');});
    await page.goto(origin+'/');
    await page.locator('.directory-row').nth(2).waitFor();
    const signal=kind=>peer.evaluate(name=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('fixture acknowledgement unavailable')),4000);
      window.__directorySender.onmessage=event=>{
        if(event.data==='ack:'+name){clearTimeout(timer);resolve();}
      };
      window.__directorySender.postMessage(name);
    }),kind);
    async function observe(id,pinned,recent=false,temporary=false) {
      const state=await page.evaluate(()=>({
        pinned:[...document.querySelectorAll('.directory-row')].filter(row=>row.querySelector('.directory-pin')?.ariaPressed==='true')
          .map(row=>row.querySelector('.directory-open').textContent.replace('検証用 ','')).sort(),
        recent:[...document.querySelectorAll('.project-directory h3')].some(node=>node.textContent==='最近開いたプロジェクト'),
        temporary:document.querySelector('.project-directory [role=status]')?.textContent.includes('現在の画面でのみ有効')===true,
        rows:document.querySelectorAll('.directory-row').length
      }));
      const clean=errors.length===0;
      errors.length=0;
      checks.push({id,pass:JSON.stringify(state.pinned)===JSON.stringify(pinned)&&state.recent===recent&&state.temporary===temporary&&state.rows===3&&clean});
    }
    await observe('initial',['alpha'],true);
    await signal('other-key'); await observe('other-key',['alpha'],true);
    await signal('other-area'); await observe('other-area',['alpha'],true);
    await signal('clear'); await observe('clear',[]);
    await signal('named'); await observe('named',['gamma']);
    await signal('temporary');
    await page.getByRole('button',{name:'検証用 betaを固定',exact:true}).click();
    await page.locator('.project-directory [role=status]').filter({hasText:'現在の画面でのみ有効'}).waitFor();
    await observe('temporary',['beta','gamma'],false,true);
    await signal('clear'); await observe('temporary-clear',['beta','gamma'],false,true);
    await signal('storage-denied'); await observe('storage-denied',['beta','gamma'],false,true);
    if((await context.cookies()).length||unexpected||expected.size||pages!==2||
        context.pages().length!==2||page.url()!==origin+'/'||peer.url()!==origin+'/peer'||
        errors.length||checks.length!==checkIds.length||checks.some((check,index)=>check.id!==checkIds[index]))
      throw new Error('fixture-incomplete');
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
