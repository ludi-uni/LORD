// Interactive native sign-in uses the same dedicated profile as an approved run.
import {mkdir} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {cliProfile,resolveCliPath,childEnvironment} from '../g6a/orchestration-cli.mjs';
const [, ,id,...extra]=process.argv;
const home=cliProfile(id);
if(!home||extra.length)throw Error('使い方: node scripts/setup-project-cli.mjs codex|claude|devin|agy|qoder');
const executable=await resolveCliPath(id);
if(!executable)throw Error('CLIの実行ファイルを確認してください。');
await mkdir(home,{recursive:true,mode:0o700});
const args=id==='codex'?['-c','forced_login_method="chatgpt"','login']:id==='devin'||id==='claude'?['auth','login']:id==='qoder'?['--config-dir',home]:[];
console.log('このCLIの専用プロファイルでログインし、契約を確認して終了してください。',home);
const child=spawn(executable,args,{cwd:home,env:childEnvironment(id,home),stdio:'inherit',shell:false});
child.on('error',()=>{console.error('CLIを起動できませんでした。');process.exitCode=1;});
child.on('close',code=>{process.exitCode=code??1;});
