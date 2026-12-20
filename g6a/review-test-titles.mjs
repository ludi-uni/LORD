import {parse} from 'acorn';

const maxBytes=1024*1024;
const inside=(span,node)=>node&&node.start<=span.start&&span.end<=node.end;

// Only direct, statically bound calls. Never load or execute the reviewed module.
function directCall(statement){
  if(statement?.type!=='ExpressionStatement')return;
  const expression=statement.expression;
  const call=expression.type==='AwaitExpression'?expression.argument:expression;
  if(call.type!=='CallExpression'||call.optional)return;
  const args=call.arguments,fn=args.at(-1);
  if(args.length!==2&&!(args.length===3&&args[1].type==='ObjectExpression'))return;
  if(fn.type!=='FunctionExpression'&&fn.type!=='ArrowFunctionExpression')return;
  return call;
}

function staticName(arg){
  if(arg.type==='Literal'&&typeof arg.value==='string')return arg.value;
  if(arg.type==='TemplateLiteral'&&!arg.expressions.length)return arg.quasis[0].value.cooked;
  return null;
}

function importsOf(body){
  const names=new Map();
  for(const declaration of body){
    if(declaration.type!=='ImportDeclaration'||declaration.source.value!=='node:test')continue;
    for(const item of declaration.specifiers){
      const name=item.type==='ImportDefaultSpecifier'?'default':item.imported?.name;
      if(['default','test','it'].includes(name))names.set(item.local.name,name);
    }
  }
  return names;
}

// An exhaustive repair policy can authorize a fixed number of top-level
// names in the appended tests. Nested calls and existing tests stay protected.
export function appendedTitleRanges(text,from){
  if(Buffer.byteLength(text)>maxBytes)return null;
  try{
    const {body}=parse(text,{sourceType:'module',ecmaVersion:'latest'});
    const imports=importsOf(body),ranges=[];
    for(const statement of body){
      if(statement.start<from)continue;
      const call=directCall(statement);
      if(!call||call.callee.type!=='Identifier'||!imports.has(call.callee.name))continue;
      const arg=call.arguments[0];
      if(staticName(arg)===null)return null;
      ranges.push({start:arg.start,end:arg.end});
    }
    return ranges;
  }catch{
    return null;
  }
}

// An unsupported nested test (including an unrelated or shadowed t.test)
// must not turn a disputed name into confirmed executable evidence.
function nestedName(fn,span,imports){
  const pending=[fn];
  while(pending.length){
    const node=pending.pop();
    if(!inside(span,node))continue;
    if(node.type==='CallExpression'&&inside(span,node.arguments[0])){
      const c=node.callee,name=c.type==='Identifier'?c.name:c.property?.name;
      if(imports.has(name)||['test','it','skip','only','todo'].includes(name)||c.computed)return true;
    }
    for(const value of Object.values(node)){
      if(Array.isArray(value)){for(const child of value)if(child?.type)pending.push(child);}
      else if(value?.type)pending.push(value);
    }
  }
  return false;
}

function inspect(bytes,offset,length){
  const text=bytes.toString('utf8');
  // Evidence is UTF-8. Acorn positions are JS string offsets. Both endpoints
  // have already been verified to fall on character boundaries.
  const start=bytes.toString('utf8',0,offset).length;
  const span={start,end:start+bytes.toString('utf8',offset,offset+length).length};
  const {body}=parse(text,{sourceType:'module',ecmaVersion:'latest'});
  const imports=importsOf(body),names=[],rest=[];
  let cursor=0,selected=-1,executable=false;
  function record(call){
    const arg=call.arguments[0],value=staticName(arg);
    if(value===null)return;
    if(inside(span,arg))selected=names.length;
    names.push(value);
    rest.push(text.slice(cursor,arg.start));
    cursor=arg.end;
  }
  for(const statement of body){
    const call=directCall(statement);
    if(!call||call.callee.type!=='Identifier'||!imports.has(call.callee.name))continue;
    record(call);
    const args=call.arguments,fn=args.at(-1),param=fn.params[0];
    if((inside(span,fn)&&!nestedName(fn,span,imports))||inside(fn,span)||
      (args.length===3&&inside(span,args[1])))executable=true;
    // A sole direct child cannot be preceded by a parameter reassignment or
    // shadowed by another binding in the parent callback.
    if(imports.get(call.callee.name)==='it'||fn.params.length!==1||param.type!=='Identifier'||
      fn.body.type!=='BlockStatement'||fn.body.body.length!==1)continue;
    const child=directCall(fn.body.body[0]),c=child?.callee;
    if(c?.type==='MemberExpression'&&!c.computed&&!c.optional&&c.object.type==='Identifier'&&
      c.object.name===param.name&&c.property.name==='test')record(child);
  }
  rest.push(text.slice(cursor));
  return {names,rest,selected,executable};
}

// true = only static names changed, false = the cited edit changes executable
// material, null = inconclusive (ask for evidence, never infer a verdict).
export function testTitleChange(before,after,edit){
  if(before.length>maxBytes||after.length>maxBytes)return null;
  try{
    const a=inspect(before,edit.oldOffset,edit.priorBytes),b=inspect(after,edit.offset,edit.length);
    const sameCode=a.rest.length===b.rest.length&&a.rest.every((s,i)=>s===b.rest[i]);
    if(a.selected>=0||b.selected>=0){
      return sameCode&&a.selected===b.selected&&a.names[a.selected]!==b.names[b.selected]?true:null;
    }
    return !sameCode&&a.executable&&b.executable?false:null;
  }catch{
    // Invalid or excessively nested source cannot support a terminal finding.
    return null;
  }
}
