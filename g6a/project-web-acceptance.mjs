// Owner-composed browser checks for two fixed LORD UI components.
// All executable inputs come from the trusted installation and are frozen before approval.
// Only the registered candidate pair is mounted as /src; no project scripts run in the host.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {goalAcceptance} from './goal-acceptance.mjs';
import {createRunner} from './generic-runner.mjs';
import {canonicalDigest,compileProfile,makeRef,ownerProfiles} from './runner-profile.mjs';
import {directoryCheck,runListCheck} from './browser-checks.mjs';
import {check,manifest,readRegular,sha256,verifyManifest} from './tree-store-v2.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const image={id:'sha256:bcdbb3fb9610f14eda67f39fc609f162ad8c3c28697d6ff3f4adae55c15c3f1d',platform:'linux/amd64',
  maskedVolumes:['/home/openhands/.openhands','/projects']};
const playwrightFiles={
  "playwright-core/index.js": "playwright-core/index.js",
  "playwright-core/package.json": "playwright-core/package.json",
  "playwright-core/browsers.json": "playwright-core/browsers.json",
  "playwright-core/lib/bootstrap.js": "playwright-core/lib/bootstrap.js",
  "playwright-core/lib/coreBundle.js": "playwright-core/lib/coreBundle.js",
  "playwright-core/lib/utilsBundle.js": "playwright-core/lib/utilsBundle.js",
  "playwright-core/lib/webp_codec.wasm": "playwright-core/lib/webp_codec.wasm",
  "babel.cjs": "playwright/lib/transform/babelBundle.js"
};
const reactFiles={
  "react.js": "react/cjs/react.production.js",
  "react-dom.js": "react-dom/cjs/react-dom.production.js",
  "react-dom-client.js": "react-dom/cjs/react-dom-client.production.js",
  "scheduler.js": "scheduler/cjs/scheduler.production.js"
};

function verifiedFiles(root,files,expected){
  const rows=Object.entries(files).map(([target,source])=>[target,readRegular(path.join(root,source),4*1024*1024)]);
  check(canonicalDigest(Object.fromEntries(rows.map(([name,bytes])=>[name,sha256(bytes)])))===expected,
    'web-runtime-mismatch');
  return rows;
}

const directory={
  check:directoryCheck,scope:'directory',driver:'project-directory-browser.cjs',
  paths:['g6a/request-ui/desk-navigation.mjs','g6a/request-ui/project-directory.jsx'],
  fixtures:[],baseline:['clear'],negative:['storage-denied'],
  description:'Playwrightでプロジェクト一覧の8条件を検査します。固定と履歴の初期表示、一括削除、個別更新、別キー・別保存先の除外、一時保存とその維持、保存先の取得拒否で例外がないことを確認します。'
};
const runList={
  check:runListCheck,scope:'run-list',driver:'project-run-list-browser.cjs',
  paths:['g6a/request-ui/expiry-time.mjs','g6a/request-ui/project-run-list.jsx'],
  fixtures:['client.mjs','delivery-status.jsx','expiry-countdown.jsx','orchestration-status.mjs','project-run-route.mjs','project-session.mjs'],
  baseline:['future','ticking'],negative:['invalid'],
  description:'Playwrightで実行一覧の8条件を検査します。承認待ちの残り時間、期限切れ、期限不明、実行中と完了、保留、詳細リンク、残り時間の更新、期限切れへの切り替えを確認します。'
};

function browserKit(store,playwrightModules,target){
  check(typeof playwrightModules==='string'&&path.isAbsolute(playwrightModules),'playwright-modules-not-absolute');
  const rows=[
    ...verifiedFiles(playwrightModules,playwrightFiles,'49e1f7415f66673314832a700efc310db8d7ca09548881c731b55cbea3543f0e'),
    ...verifiedFiles(path.join(here,'node_modules'),reactFiles,'602891ad57c990837c16d4d8b9cd355bf0a146470c8a9e4455a95dff0d73c47d'),
    ...target.fixtures.map(file=>[file,readRegular(path.join(here,'request-ui',file),512*1024)]),
    ['check.cjs',readRegular(path.join(here,target.driver),128*1024)],
    ['style.css',readRegular(path.join(here,'request-ui/style.css'),512*1024)]
  ];
  const tree=manifest(rows.map(([name,bytes])=>({path:name,mode:'100644',size:bytes.length,sha256:store.put(bytes)})),store.limits);
  return {ref:makeRef(target.scope+'-browser-tools',1,tree.digest),manifest:tree,origin:'owner:'+target.scope+'-browser-v1'};
}

function acceptance(target,{projectId,folderBinding,task,baseline,store,playwrightModules,
    promptStyle,editMode,contextMode}){
  const {paths,check:{id,parser,steps,counts}}=target;
  const base=verifyManifest(baseline,store.limits);
  check(base.files.length===paths.length&&base.files.every((file,i)=>file.path===paths[i]),target.scope+'-input-scope');
  for(const file of base.files)store.get(file);
  const kit=browserKit(store,playwrightModules,target);
  const declaration={id,version:1,image,network:'none',writable:['/tmp','/out'],generated:['/out'],
    environment:{os:'linux',tools:['Node.js 24','Chromium 156.0.8078.79','Playwright 1.64.1','React 19.3.1']},
    prepare:{requiredPaths:paths,cache:kit.ref},capabilities:[],
    commands:{test:{argv:['/usr/local/bin/node','/cache/check.cjs'],cwd:'.',setupArgv:[],artifacts:[],
      parser,minTests:steps.length,
      limits:{wallMs:30000,cpuMillis:2000,memoryMiB:1024,pids:192,tmpMiB:192,outMiB:1,logBytes:4096}}}};
  const profiles=ownerProfiles([declaration]);
  const runner=createRunner({registry:profiles,store,cacheRegistry:new Map([[kit.ref.ref,kit]])});
  const observation=failures=>canonicalDigest({result:failures.length?'test-failed':'pass',counts:counts(failures)});
  const oracle=Buffer.from(JSON.stringify({expected:observation([]),baseline:observation(target.baseline),negative:observation(target.negative)}));
  const rule={id,method:'cli',phase:'test',oracleKind:'tests',requirementKind:'bug',inputs:paths,protection:[],
    description:target.description,
    profile:compileProfile(declaration).ref,oracle:{path:id+'.json',size:oracle.length,sha256:store.put(oracle)}};
  return goalAcceptance({projectId,folderBinding,task,baseline:base,store,oracleStore:store,profiles,runner,
    checks:[rule],promptStyle,editMode,contextMode});
}

export const projectDirectoryAcceptance=options=>acceptance(directory,options);
export const projectRunListAcceptance=options=>acceptance(runList,options);
