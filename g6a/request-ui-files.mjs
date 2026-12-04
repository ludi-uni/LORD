import fs from 'node:fs';
import path from 'node:path';

const instructions='設定担当者に依頼デスクのビルドと配置を確認してもらい、もう一度開いてください。';
const missing=name=>({issue:`画面ファイル「${name}」を読み込めません。${instructions}`});

// The built Vite entry is small and can be replaced while LORD is running.
// Resolve its current JS and CSS on each entry request, including after a repair.
export function readRequestUi(root){
  let html;
  try{html=fs.readFileSync(path.join(root,'index.html'),'utf8');}
  catch{return missing('index.html');}
  let hasModule=false;
  for(const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)){
    const module=/^<script\b/i.test(tag)&&/\btype\s*=\s*["']module["']/i.test(tag);
    const style=/^<link\b/i.test(tag)&&/\brel\s*=\s*["'](?:stylesheet|modulepreload)["']/i.test(tag);
    if(!module&&!style)continue;
    const url=(module?/\ssrc\s*=\s*["']([^"']+)["']/i:/\shref\s*=\s*["']([^"']+)["']/i).exec(tag)?.[1];
    const file=/^\/request-ui\/(assets\/[\w.-]+\.(?:js|css))$/.exec(url??'')?.[1];
    const suffix=module||/\brel\s*=\s*["']modulepreload["']/i.test(tag)?'.js':'.css';
    if(!file?.endsWith(suffix))return {issue:`依頼デスクの index.html が正しいビルドを参照していません。${instructions}`};
    const target=path.join(root,file);
    try{
      const stat=fs.statSync(target);
      if(!stat.isFile()||!stat.size)return missing(file);
      fs.accessSync(target,fs.constants.R_OK);
    }catch{return missing(file);}
    if(module)hasModule=true;
  }
  return hasModule?{html}:{issue:`依頼デスクの起動スクリプトが index.html にありません。${instructions}`};
}

export const requestUiIssue=root=>readRequestUi(root).issue;
