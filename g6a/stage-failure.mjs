// Why a stage stopped on an error that has no message of its own. Exception
// text may hold absolute paths, so only a closed kind and a short code are kept.
import {TrustedProjectFileError} from './trusted-project-files.mjs';

const fileCalls=new Set(['access','close','copyfile','fstat','fsync','ftruncate','link','lstat','mkdir','mkdtemp','open','opendir','read','readdir','readlink','realpath','rename','rm','rmdir','scandir','stat','unlink','utime','write']);
const systemCode=/^E[A-Z0-9]{2,20}$/,shortCode=/^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const points={
  prepare:'担当の準備中に停止しました',
  'before-send':'担当へ送信する前の確認で停止しました',
  'after-reply':'回答を受信しましたが、その後の確認で停止しました',
  complete:'担当の完了を記録する処理で停止しました'
};

export function failureCause(error,nested=false){
  if(error?.code==='ERR_SQLITE_ERROR')return {kind:'database',code:error.errcode===5?'busy':'failed',...(Number.isInteger(error.errcode)?{errcode:error.errcode}:{})};
  if(error instanceof TrustedProjectFileError)return {kind:'file-check',code:shortCode.test(error.code)?error.code:'refused'};
  if(typeof error?.syscall==='string'&&systemCode.test(error.code??''))return {kind:fileCalls.has(error.syscall)?'file-system':'system',code:error.code};
  // A failed operation record is wrapped once; the wrapper itself says nothing.
  if(!nested&&error?.cause instanceof Error)return failureCause(error.cause,true);
  const code=[error?.code,error?.name].find(value=>typeof value==='string'&&shortCode.test(value));
  return {kind:'unexpected',code:code??'unknown'};
}

export function causeText({kind,code}){
  if(kind==='database')return code==='busy'?'データベースの競合':'データベースの処理の失敗';
  if(kind==='file-system')return 'ファイルやフォルダを操作できませんでした：'+code;
  if(kind==='system')return 'プログラムの起動または通信の失敗：'+code;
  if(kind==='connection')return '接続先の準備または後片付けの失敗：'+code;
  if(kind==='file-check')return '対象のファイルやフォルダを確認できませんでした：'+code;
  return '想定外のエラー：'+code;
}

// Changes made before the stop stay on disk even though the reply is not used.
// LORD records every change as "<action>-requested" before it touches a file.
export const stageFailureText=({point,cause},operations=[])=>points[point]+'（'+causeText(cause)+'）。'+
  (point==='prepare'?'':'この担当の報告は採用していません。')+
  (operations.some(op=>op.action?.endsWith('-requested'))?'停止前に行ったファイル変更は残っている可能性があります。操作記録を確認してください。':'');
