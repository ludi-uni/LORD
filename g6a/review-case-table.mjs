export const testAppendLimit=6*1024;
const word=char=>!!char&&/[A-Za-z0-9_$]/.test(char);

function trivia(text,at){
  for(;;){
    while(/\s/.test(text[at]??''))at++;
    if(text.startsWith('//',at)){
      at+=2;while(at<text.length&&text[at]!=='\n'&&text[at]!=='\r')at++;
    }else if(text.startsWith('/*',at)){
      const end=text.indexOf('*/',at+2);if(end<0)return -1;at=end+2;
    }else return at;
  }
}

function quoted(text,at){
  const quote=text[at];if(quote!=="'"&&quote!=='"')return null;
  let value='',i=at+1;
  while(i<text.length){
    const char=text[i++];
    if(char===quote)return {end:i,value};
    if(char==='\\'){
      const escape=text[i++];if(!escape)return null;
      const simple={n:'\n',r:'\r',t:'\t',b:'\b',f:'\f',v:'\v',0:'\0'};
      if(escape==='x'){
        const hex=text.slice(i,i+2);if(!/^[0-9a-f]{2}$/i.test(hex))return null;
        value+=String.fromCharCode(Number.parseInt(hex,16));i+=2;
      }else if(escape==='u'){
        const hex=text.slice(i,i+4);if(!/^[0-9a-f]{4}$/i.test(hex))return null;
        value+=String.fromCharCode(Number.parseInt(hex,16));i+=4;
      }else value+=simple[escape]??escape;
    }else{
      if(char==='\n'||char==='\r')return null;
      value+=char;
    }
  }
  return null;
}

function literal(text,at){
  const string=quoted(text,at);if(string)return {...string,string:true};
  for(const token of ['true','false','null','undefined'])
    if(text.startsWith(token,at)&&!word(text[at+token.length]))return {end:at+token.length,string:false};
  const number=text.slice(at).match(/^-?(?:(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?)/)?.[0];
  return number&&!word(text[at+number.length])?{end:at+number.length,string:false}:null;
}

function table(text,at,parameterCount){
  const keys=new Set();let i=at+1;
  for(;;){
    i=trivia(text,i);if(i<0||text[i]!== '[')return null;i++;
    i=trivia(text,i);const id=literal(text,i);
    if(!id?.string||!id.value.trim())return null;
    i=id.end;
    for(let value=0;value<=parameterCount;value++){
      i=trivia(text,i);if(i<0||text[i]!==',')return null;
      i=trivia(text,i+1);const item=literal(text,i);if(!item)return null;i=item.end;
    }
    i=trivia(text,i);if(i<0||text[i]!==']'||keys.has(id.value))return null;
    keys.add(id.value);i=trivia(text,i+1);
    if(i<0)return null;
    if(text[i]===']')return {end:i+1,count:keys.size};
    if(text[i]!==',')return null;
    i=trivia(text,i+1);if(i<0)return null;
    if(text[i]===']')return {end:i+1,count:keys.size};
  }
}

// This is only a compactness hint. It recognizes a deliberately small, literal
// subset of JavaScript and rejects anything that would need interpretation.
export function hasExplicitCaseTable(text,parameterCount,stepCount){
  if(typeof text!=='string'||!Number.isSafeInteger(parameterCount)||parameterCount<0||
    !Number.isSafeInteger(stepCount)||stepCount<2||Buffer.byteLength(text,'utf8')>testAppendLimit)return false;
  for(let i=0;i<text.length;){
    const next=trivia(text,i);if(next<0||next>=text.length)return false;
    i=next;
    if(text[i]==="'"||text[i]==='"'||text[i]==='`'){
      const quote=text[i++];while(i<text.length){if(text[i]==='\\')i+=2;else if(text[i++]===quote)break;}continue;
    }
    const declaration=['const','let','var'].find(token=>text.startsWith(token,i)&&!word(text[i-1])&&!word(text[i+token.length]));
    if(!declaration){i++;continue;}
    let at=trivia(text,i+declaration.length);if(at<0||!/[A-Za-z_$]/.test(text[at]??'')){i+=declaration.length;continue;}
    at++;while(word(text[at]))at++;
    at=trivia(text,at);if(at<0||text[at]!=='='){i+=declaration.length;continue;}
    at=trivia(text,at+1);if(at<0||text[at]!=='['){i+=declaration.length;continue;}
    const found=table(text,at,parameterCount);
    if(!found){i+=declaration.length;continue;}
    const tail=trivia(text,found.end);
    if(tail>=0&&(tail===text.length||text[tail]===';')&&found.count===stepCount)return true;
    i+=declaration.length;
  }
  return false;
}
