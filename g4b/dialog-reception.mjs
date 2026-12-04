import {publicText,proposal} from './pure-trial.mjs';

export function readDialogReply(raw){
  const diagnostic={bytes:typeof raw==='string'?Buffer.byteLength(raw):0,issues:[]};
  let payload;
  try{
    if(!raw||diagnostic.bytes>131072)throw Error();
    payload=JSON.parse(raw);
    if(!payload||Array.isArray(payload)||typeof payload!=='object'||typeof payload.ready!=='boolean')throw Error();
  }catch{
    diagnostic.issues.push('response-format');
    return {diagnostic};
  }
  try{
    return {payload,reply:publicText(payload.reply,32768),diagnostic};
  }catch{
    diagnostic.issues.push(typeof payload.reply==='string'&&Buffer.byteLength(payload.reply)>32768?'reply-size':'reply-policy');
    return {diagnostic};
  }
}

// Called only for a normally completed official turn. Never sends, truncates or repairs a proposal.
export function receiveDialog(raw,workspaceSpecification=null){
  let {payload:o,reply,diagnostic}=readDialogReply(raw);
  let body=null;
  if(diagnostic.issues.includes('response-format'))return {reply:'LORD：応答は終了しましたが、指定形式で読めませんでした。仕様は採用していません。',body,diagnostic};
  if(!reply)return {reply:'LORD：応答は終了しましたが、返信本文が表示条件を満たさず、仕様は採用していません。'+(diagnostic.issues.includes('reply-size')?'次のターンでは短い要約を指定できます。':''),body,diagnostic};
// Workspace drafts and public trials have distinct acceptance contracts. The shared
// format, byte limit and public reply checks above apply to both.
if(workspaceSpecification && (!o.ready || workspaceSpecification(o)))return {reply,body:null,diagnostic};
try{body=proposal(o)}catch{const empty=Array.isArray(o.criteria)&&o.criteria.some(c=>Array.isArray(c?.cases)&&c.cases.some(v=>v?.category==='empty'&&v.input!==''));diagnostic.issues.push(empty?'empty-case-not-empty':'proposal-contract');reply+='\nLORD：仕様は未採用です。'+(empty?'空入力ケースの入力は、空白や改行ではなく長さ0の文字列にしてください。':'要求・判定例・期待値を確認してください。')}return {reply,body,diagnostic}}
