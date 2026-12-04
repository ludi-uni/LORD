import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {lstatSync} from 'node:fs';

// The helper is fixed at service startup. Paths and expected identities travel as
// JSON data on stdin; none are interpolated into PowerShell or C# source.
const command=String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
$job=[Console]::In.ReadToEnd() | ConvertFrom-Json
$src=@'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
public static class LordFileOp {
  [StructLayout(LayoutKind.Sequential)]
  struct Info {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern SafeFileHandle CreateFile(string name,uint access,uint share,IntPtr security,uint open,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle file,out Info info);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle file,int kind,IntPtr data,uint size);

  const uint Delete=0x10000, ReadAttributes=0x80, GenericRead=0x80000000;
  const uint Backup=0x02000000, OpenReparse=0x00200000;
  static SafeFileHandle Checked(string name,string identity,bool directory,bool forMutation,uint maxLinks=1) {
    uint access=forMutation ? Delete | ReadAttributes | (directory?0u:GenericRead) : ReadAttributes;
    var file=CreateFile(name,access,1,IntPtr.Zero,3,Backup|OpenReparse,IntPtr.Zero);
    Info info;
    if(!file.IsInvalid && GetFileInformationByHandle(file,out info) &&
        (((ulong)info.IndexHigh<<32)|info.IndexLow).ToString()==identity &&
        (info.Attributes&0x400)==0 && ((info.Attributes&0x10)!=0)==directory &&
        (directory||(info.Links>=1&&info.Links<=maxLinks))) return file;
    file.Dispose(); throw new IOException("Entry or access changed.");
  }

  // Check and hold ancestors root-first. No delete or write sharing while the
  // checked child handle is opened and committed.
  public static void Apply(string source,string destination,string id,bool directory,string expectedHash,
      string[] parents,string[] ids,bool generated,ulong length,long writeTime,uint links) {
    var locks=new List<SafeFileHandle>();
    try {
      for(int i=0;i<parents.Length;i++) locks.Add(Checked(parents[i],ids[i],true,false));
      if(generated&&!String.IsNullOrEmpty(destination))throw new IOException("Unexpected destination.");
      using(var file=Checked(source,id,directory,true,generated?links:1)) {
        if(!directory&&generated){
          Info info;
          if(!GetFileInformationByHandle(file,out info)||
             (((ulong)info.SizeHigh<<32)|info.SizeLow)!=length||
             (((long)(uint)info.Write.dwHighDateTime<<32)|(uint)info.Write.dwLowDateTime)!=writeTime)
            throw new IOException("Build output changed.");
        }else if(!directory) {
          using(var alias=new SafeFileHandle(file.DangerousGetHandle(),false))
          using(var stream=new FileStream(alias,FileAccess.Read))
          using(var sha=SHA256.Create()) {
            if(!String.Equals(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-",""),expectedHash,StringComparison.OrdinalIgnoreCase))
              throw new IOException("Content changed.");
          }
        }
        if(String.IsNullOrEmpty(destination)) {
          // Disposition applies to this verified handle. Nonempty directories fail.
          var data=Marshal.AllocHGlobal(1);
          try{
            Marshal.WriteByte(data,1);
            if(!SetFileInformationByHandle(file,4,data,1))throw new IOException("Deletion refused.");
          }finally{Marshal.FreeHGlobal(data);}
        }else{
          var name=System.Text.Encoding.Unicode.GetBytes(destination);
          int lengthOffset=2*IntPtr.Size,nameOffset=lengthOffset+4;
          int size=nameOffset+name.Length+2+IntPtr.Size;
          var data=Marshal.AllocHGlobal(size);
          try {
            // ReplaceIfExists=false, RootDirectory=NULL, UTF-16 path with NUL padding.
            for(int i=0;i<size;i++)Marshal.WriteByte(data,i,0);
            Marshal.WriteInt32(data,lengthOffset,name.Length);
            Marshal.Copy(name,0,IntPtr.Add(data,nameOffset),name.Length);
            if(!SetFileInformationByHandle(file,3,data,(uint)size))throw new IOException("Rename refused.");
          }finally{Marshal.FreeHGlobal(data);}
        }
      }
    }finally{for(int i=locks.Count-1;i>=0;i--)locks[i].Dispose();}
  }
}
'@
Add-Type -TypeDefinition $src -ErrorAction Stop
foreach($item in $job.items){
  [LordFileOp]::Apply($item.source,$item.destination,$item.id,$item.directory,$item.hash,[string[]]$item.parents,[string[]]$item.ids,[bool]$item.generated,[UInt64]$item.length,[Int64]$item.writeTime,[UInt32]$item.links)
}
`;
const encoded=Buffer.from(command,'utf16le').toString('base64');
export function applyWindowsEntryChanges(entries){
  invokeWindows(entries,false);
}
// Only individual directory entries in the already isolated, named Cargo job.
export function unlinkStagedBuildEntries(stagingRoot,entries){
  const root=path.resolve(stagingRoot);
  if(path.basename(root)!=='entry'||(!/^\.lord-cargo-trash-[0-9a-f-]{36}$/.test(path.basename(path.dirname(root)))||path.basename(path.dirname(path.dirname(root)))!=='ui-bakeoff'))throw Error('生成物の退避先が不正です。');
  for(const item of entries){
    const relative=path.relative(root,item.source);
    if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||item.destination)throw Error('生成物の範囲外です。');
  }
  invokeWindows(entries,true);
}
function invokeWindows(entries,generated){
  if(process.platform!=='win32')throw Error('Windowsでのみ利用できます。');
  const items=entries.map(entry=>{
    const parents=new Set();
    for(const location of [entry.source,entry.destination].filter(Boolean)){
      for(let dir=path.dirname(location);;dir=path.dirname(dir)){
        parents.add(dir);
        if(path.dirname(dir)===dir)break;
      }
    }
    const ordered=[...parents].sort((a,b)=>a.length-b.length);
    const ids=ordered.map(dir=>{
      const stat=lstatSync(dir,{bigint:true});
      if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('親フォルダを確認できません。');
      return String(stat.ino);
    });
    return {...entry,generated,parents:ordered,ids};
  });
  execFileSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded],
    {windowsHide:true,stdio:['pipe','ignore','ignore'],input:JSON.stringify({items}),timeout:120000});
}

