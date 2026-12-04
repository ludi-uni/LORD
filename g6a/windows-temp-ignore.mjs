import {execFileSync} from 'node:child_process';
import path from 'node:path';

const source=[
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)',
  "$request=[Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$src=@'",
  'using System;',
  'using System.IO;',
  'using System.Text;',
  'using System.Security.Cryptography;',
  'using Microsoft.Win32.SafeHandles;',
  'using System.Runtime.InteropServices;',
  'public static class LordTempIgnore {',
  ' [StructLayout(LayoutKind.Sequential)] struct Info { public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Creation,Access,Write; public uint Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow; }',
  ' [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFile(string n,uint a,uint s,IntPtr q,uint c,uint f,IntPtr t);',
  ' [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle h,out Info i);',
  ' const uint Read=0x80000000,Write=0x40000000,ReadAttr=0x80,OpenExisting=3,CreateNew=1,Normal=0x80,Backup=0x02000000,OpenReparse=0x00200000;',
  ' static string Id(Info i){return (((ulong)i.IndexHigh<<32)|i.IndexLow).ToString();}',
  ' static string Hash(byte[] b){using(var h=SHA256.Create())return BitConverter.ToString(h.ComputeHash(b)).Replace("-","").ToLowerInvariant();}',
  ' static SafeFileHandle LockRoot(string path,string expected){var h=CreateFile(path,ReadAttr,1,IntPtr.Zero,OpenExisting,Backup|OpenReparse,IntPtr.Zero);Info i;if(h.IsInvalid||!GetFileInformationByHandle(h,out i)||(i.Attributes&0x400)!=0||Id(i)!=expected){h.Dispose();throw new IOException("root changed");}return h;}',
  ' public static bool Append(string root,string rootId,string file,string expected,bool absent){using(var parent=LockRoot(root,rootId))using(var h=CreateFile(file,Read|Write|ReadAttr,0,IntPtr.Zero,absent?CreateNew:OpenExisting,Normal|OpenReparse,IntPtr.Zero)){Info i;if(h.IsInvalid||!GetFileInformationByHandle(h,out i)||(i.Attributes&0x400)!=0||i.Links!=1)throw new IOException("file changed");using(var stream=new FileStream(h,FileAccess.ReadWrite)){if(stream.Length>262144)throw new IOException("large");byte[] before=new byte[stream.Length];int at=0,n;while(at<before.Length&&(n=stream.Read(before,at,before.Length-at))>0)at+=n;if(at!=before.Length)throw new IOException("read");if((absent&&before.Length!=0)||(!absent&&!String.Equals(Hash(before),expected,StringComparison.OrdinalIgnoreCase)))throw new IOException("preimage");bool crlf=false;for(int x=0;x+1<before.Length;x++)if(before[x]==13&&before[x+1]==10){crlf=true;break;}string prefix=before.Length==0?"":(before[before.Length-1]==10?"":(crlf?"\\r\\n":"\\n"));byte[] suffix=Encoding.UTF8.GetBytes(prefix+"/temp/"+(crlf?"\\r\\n":"\\n"));stream.Position=stream.Length;stream.Write(suffix,0,suffix.Length);stream.Flush(true);return absent;}}}',
  '}',
  "'@",
  'Add-Type -TypeDefinition $src -ErrorAction Stop',
  '$created=[LordTempIgnore]::Append($request.root,$request.rootId,$request.file,$request.beforeDigest,[Convert]::ToBoolean($request.absent))',
  '[Console]::Out.Write((@{created=$created}|ConvertTo-Json -Compress))'
].join('\n');
const encoded=Buffer.from(source,'utf16le').toString('base64');
export function appendLiteralTempIgnore({root,rootId,file,beforeDigest,absent}) {
  const powershell=path.join(process.env.SystemRoot??'','System32','WindowsPowerShell','v1.0','powershell.exe');
  return JSON.parse(execFileSync(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded],{windowsHide:true,encoding:'utf8',input:JSON.stringify({root,rootId,file,beforeDigest:beforeDigest??'',absent}),timeout:30000}).trim());
}
