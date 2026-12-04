// Parse supplied strings only. Never resolve/import workspace modules or their configuration.
import {createRequire} from 'node:module';import path from 'node:path';import {sum} from '../../g4b/workspace-tree.mjs';
const require=createRequire(import.meta.url);export const ruleVersion='relative-esm-v1/static-1';
export function analyze(files,verifier,{baseline=false}={}){
 const diagnostics=[],exports=new Map(),stars=new Map(),names=Object.keys(files).filter(n=>n.endsWith('.mjs')).sort();const result={ruleVersion,tools:null,tree:sum(files),modules:names.length,phase:baseline?'baseline':'candidate',diagnostics};
 const issue=(file,node,rule,message)=>diagnostics.push({file,line:node?.loc?.start.line??1,column:(node?.loc?.start.column??0)+1,rule,message});
 try{const acorn=require('acorn'),walk=require('acorn-walk');result.tools={acorn:acorn.version,walk:require('acorn-walk/package.json').version};const pins=require('./package.json').dependencies;if(acorn.version!==pins.acorn||result.tools.walk!==pins['acorn-walk'])throw Error('version');
 for(const name of names){let ast;try{ast=acorn.parse(files[name],{sourceType:'module',ecmaVersion:2024,locations:true})}catch(e){if(!(e instanceof SyntaxError))throw e;issue(name,{loc:{start:e.loc}},'syntax',e.message);continue}
 const declared=new Set();exports.set(name,declared);stars.set(name,[]);const spelling=n=>n?.name??n?.value;
 for(const n of ast.body){let target;if(n.source){const id=n.source.value;target=path.posix.join(path.posix.dirname(name),id);if(!/^\.\.?\//.test(id)||!names.includes(target)){issue(name,n.source,'import.scope',`${id} は提出ツリー内の相対ESMではありません（テストにも同じ規則を適用）。`);target=null}}
 if(n.type==='ExportNamedDeclaration'){for(const s of n.specifiers)declared.add(spelling(s.exported));const d=n.declaration;if(d?.id)declared.add(d.id.name);for(const v of d?.declarations??[])walk.recursive(v.id,null,{Identifier:i=>declared.add(i.name),AssignmentPattern:(i,s,c)=>c(i.left,s),Property:(i,s,c)=>c(i.value,s)})}else if(n.type==='ExportAllDeclaration'){if(n.exported)declared.add(spelling(n.exported));else if(target)stars.get(name).push(target)}else if(n.type==='ExportDefaultDeclaration')declared.add('default')}
 walk.simple(ast,{ImportExpression:n=>issue(name,n,'import.dynamic','動的importは許可されません。'),Identifier:n=>{if(['process','require','fetch','WebAssembly','eval','Function'].includes(n.name))issue(name,n,'identifier.restricted',`${n.name} はこのプロファイルでは使用できません。`)}})}
 const has=(file,key,seen=new Set())=>!seen.has(file)&&(exports.get(file)?.has(key)||(key!=='default'&&(stars.get(file)??[]).some(f=>has(f,key,new Set([...seen,file])))));if(!baseline&&!diagnostics.some(i=>i.rule==='syntax')&&!has(verifier.entry,verifier.symbol))issue(verifier.entry,null,'entry.export',`公開入口 ${verifier.symbol} が見つかりません。`);
 return {...result,status:diagnostics.length?'contract-violation':'pass'}
 }catch{return {...result,status:'analyzer-error',error:'解析器の導入・版・入力処理を確認してください。'}}}
