import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Accept native drive paths and the fixed protocol's local file URI form.
// Reject UNC/device targets, alternate data streams and non-filesystem paths.
export function localCodexPath(value, realpath=fs.realpathSync.native){
  assert.equal(typeof value,'string');
  let p=value;
  if(/^file:/i.test(p)){
    const u=new URL(p);
    assert.ok(!u.host&&!u.search&&!u.hash&&/^\/[A-Za-z]:\//.test(u.pathname),'not a local drive URI');
    p=fileURLToPath(u,{windows:true});
  }
  if(/^\\\\\?\\[A-Za-z]:\\/.test(p))p=p.slice(4);
  assert.ok(/^[A-Za-z]:[\\/]/.test(p)&&!p.slice(2).includes(':')&&!p.includes('\0'),'not a local drive path');
  return realpath(p);
}

export function requireLocalCodexWorkspace(thread,cwd,resolve=localCodexPath){
  assert.equal(thread?.environments?.length,1,'expected one execution environment');
  const [e]=thread.environments;
  assert.equal(e.environmentId,'local');
  assert.equal(e.runtimeWorkspaceRoots?.length,1,'expected one workspace root');
  const root=resolve(cwd);
  assert.ok(resolve(e.cwd)===root&&resolve(e.runtimeWorkspaceRoots[0])===root,'Codex workspace does not resolve to its dedicated directory');
}

export function requireCodexInstructionSources(sources,home,approvedDigest){
  assert.ok(Array.isArray(sources));
  if(sources.length===0)return;
  assert.ok(sources.length===1&&typeof approvedDigest==='string'&&/^[a-f0-9]{64}$/.test(approvedDigest),'unapproved Codex instruction source');
  const file=path.join(home,'AGENTS.md');
  assert.ok(fs.lstatSync(file).isFile()&&localCodexPath(sources[0])===localCodexPath(file),'unapproved Codex instruction source');
  assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'),approvedDigest,'approved Codex instruction has changed');
}

export function requireDisabledMcp(config){
  assert.ok(config&&typeof config==='object'&&!Array.isArray(config)&&Object.values(config).every(x=>x?.enabled===false),'MCP must be explicitly disabled before creating a thread');
  return new Set(Object.keys(config));
}

export function requireNoUsableMcp(inventory,disabled){
  assert.ok(Array.isArray(inventory?.data)&&inventory.nextCursor==null,'MCP inventory missing or incomplete');
  const seen=new Set();
  for(const row of inventory.data){
    assert.ok(disabled.has(row.name)&&!seen.has(row.name)&&row.pluginId==null&&(row.environmentId==null||row.environmentId==='local'),'unknown MCP registration');
    seen.add(row.name);
    assert.ok((row.runtimeStatus==null||row.runtimeStatus==='disabled'||row.runtimeStatus==='notStarted')&&row.serverInfo==null&&row.serverCapabilities==null&&row.toolsError==null,'MCP runtime not confirmed disabled');
    assert.ok(row.tools&&typeof row.tools==='object'&&!Array.isArray(row.tools)&&Object.keys(row.tools).length===0&&Array.isArray(row.resources)&&row.resources.length===0&&Array.isArray(row.resourceTemplates)&&row.resourceTemplates.length===0,'MCP exposes capabilities');
  }
}
