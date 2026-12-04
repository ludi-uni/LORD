import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

export const workerDirectory=()=>path.join(process.env.LOCALAPPDATA,'LORD','orchestration','workspaces','swe2-medium-smoke');
export function checkWorkerDirectory(call=0){
  assert.ok([0,1,2].includes(call));
  const dir=workerDirectory(),home=process.env.LORD_CLI_DEVIN_CONFIG_DIR??path.join(process.env.LOCALAPPDATA,'LORD','orchestration','profiles','devin');
  assert.ok(fs.existsSync(dir)&&fs.realpathSync(dir)===dir&&fs.lstatSync(dir).isDirectory(),'Devin専用作業フォルダが未準備です。');
  const trustFile=path.join(home,'AppData','Roaming','devin','cli','trusted_workspaces.json');
  assert.ok(fs.existsSync(trustFile),'Devin専用プロファイルでテスト作業フォルダを信頼してください。');
  const {trusted_paths}=JSON.parse(fs.readFileSync(trustFile,'utf8'));
  assert.ok(Array.isArray(trusted_paths)&&trusted_paths.some(v=>typeof v==='string'&&path.win32.isAbsolute(v)&&path.win32.relative(v.replace(/^\\\\\?\\/,''),dir)===''),'Devinのテスト作業フォルダに対する明示的な信頼がありません。');
  const files=fs.readdirSync(dir).sort();
  const expected=call===2?['devin-1.json','task-1.txt']:[];
  assert.deepEqual(files,expected,'Devinのテスト作業フォルダの内容が想定と異なります。');
  for(const f of files){const st=fs.lstatSync(path.join(dir,f));assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1)}
  return dir;
}
