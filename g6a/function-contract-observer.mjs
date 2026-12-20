// Runs only in the restricted child. Take descriptors, not JSON snapshots:
// equal-looking replacement objects, new symbols and array reordering matter.
// Never invoke property getters to inspect an input or the global object.
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

function watch(objects,deep=false){
  const snapshots=new Map();
  function visit(object){
    if(object===null||typeof object!=='object'&&typeof object!=='function'||snapshots.has(object))return;
    const descriptors=Object.getOwnPropertyDescriptors(object);
    snapshots.set(object,{prototype:Object.getPrototypeOf(object),extensible:Object.isExtensible(object),descriptors});
    if(deep)for(const key of Reflect.ownKeys(descriptors))visit(descriptors[key].value);
  }
  for(const object of objects)visit(object);
  return ()=>{
    for(const [object,{prototype,extensible,descriptors}] of snapshots){
      if(prototype!==Object.getPrototypeOf(object)||extensible!==Object.isExtensible(object))return false;
      const keys=Reflect.ownKeys(descriptors),current=Reflect.ownKeys(object);
      if(keys.length!==current.length)return false;
      for(const [i,key] of keys.entries()){
        if(key!==current[i])return false;
        const before=descriptors[key],after=Object.getOwnPropertyDescriptor(object,key);
        if(!after||Object.keys(before).some(k=>!Object.hasOwn(after,k)||!Object.is(before[k],after[k])))return false;
      }
    }
    return true;
  };
}

const send=process.send.bind(process);
process.once('message',async ({moduleFile,exportName,inputs})=>{
  // In Node 24 inspecting built-in globals can itself install lazy properties.
  // Materialize them before taking the baseline, before any candidate import.
  Object.getOwnPropertyDescriptors(globalThis);
  const globalsIntact=watch([globalThis]);
  try{
    const subject=await import(pathToFileURL(resolve(moduleFile)).href);
    const fn=subject[exportName];
    if(typeof fn!=='function')throw Error();
    const functionIntact=watch([fn,fn.prototype]);
    let input=true,state=globalsIntact();
    const values=[];
    for(const args of inputs){
      const intact=watch(args,true);
      // Capture the result immediately. A later call may reuse an object.
      values.push(structuredClone(fn(...args)));
      if(!intact())input=false;
      if(!functionIntact()||!globalsIntact()||subject[exportName]!==fn)state=false;
    }
    send({input,state,values});
  }catch{
    send({invalid:'candidate-failed'});
  }
});
