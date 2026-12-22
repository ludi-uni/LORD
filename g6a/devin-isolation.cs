// Compiled in the private request directory with the Windows framework compiler.
// The CLI receives only a restricted token. The broker never reads its output.
using System;
using System.IO;
using System.Text;
using System.Security.Principal;
using System.Security.AccessControl;
using System.Runtime.InteropServices;
using System.ComponentModel;
using System.Collections.Generic;

class DevinIsolation {
    [StructLayout(LayoutKind.Sequential)] struct Sid { public IntPtr value; public uint attributes; }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public int cb; public IntPtr reserved, desktop, title;
        public int x,y,w,h,cols,rows,fill,flags; public short show,extra;
        public IntPtr data,input,output,error;
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public long processTime,jobTime; public uint flags; public UIntPtr min,max;
        public uint count; public UIntPtr affinity; public uint priority,schedule;
        public ulong a,b,c,d,e,f; public UIntPtr processMemory,jobMemory,peakProcess,peakJob;
    }
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool CreateRestrictedToken(IntPtr token,uint flags,int dn,IntPtr deny,int pn,IntPtr priv,int n,Sid[] restrict,out IntPtr result);
    [StructLayout(LayoutKind.Sequential)] struct Security { public int size; public IntPtr descriptor; public int inherit; }
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool SetTokenInformation(IntPtr token,int type,IntPtr buffer,int length);
    [DllImport("user32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateDesktop(string name,IntPtr device,IntPtr mode,uint flags,uint access,ref Security attributes);
    static void DefaultAcl(IntPtr token,SecurityIdentifier id){
        var acl=new RawSecurityDescriptor("D:(A;;GA;;;SY)(A;;GA;;;"+WindowsIdentity.GetCurrent().User.Value+")(A;;GA;;;"+id.Value+")").DiscretionaryAcl;
        byte[] bytes=new byte[acl.BinaryLength];acl.GetBinaryForm(bytes,0);
        IntPtr buffer=Marshal.AllocHGlobal(IntPtr.Size+bytes.Length);
        var data=IntPtr.Add(buffer,IntPtr.Size);
        Marshal.WriteIntPtr(buffer,data);Marshal.Copy(bytes,0,data,bytes.Length);
        Check(SetTokenInformation(token,6,buffer,IntPtr.Size+bytes.Length));
        Marshal.FreeHGlobal(buffer);
    }
    static IntPtr PrivateDesktop(SecurityIdentifier id){
        var name="Lord"+Guid.NewGuid().ToString("N");
        var sd=new RawSecurityDescriptor("D:(A;;GA;;;"+WindowsIdentity.GetCurrent().User.Value+")(A;;GA;;;"+id.Value+")");
        byte[] bytes=new byte[sd.BinaryLength];sd.GetBinaryForm(bytes,0);
        var sa=new Security{size=Marshal.SizeOf(typeof(Security)),descriptor=Marshal.AllocHGlobal(bytes.Length)};
        Marshal.Copy(bytes,0,sa.descriptor,bytes.Length);
        try { Check(CreateDesktop(name,IntPtr.Zero,IntPtr.Zero,0,0x000F01FF,ref sa)!=IntPtr.Zero); }
        finally { Marshal.FreeHGlobal(sa.descriptor); }
        // These non-inheritable handles live only for this one broker call.
        return Marshal.StringToHGlobalUni("WinSta0\\"+name);
    }
    [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessAsUser(IntPtr token,string app,StringBuilder line,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string dir,ref Startup start,out ProcessInfo info);
    [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attr,string name);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref Limits limits,int size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr h,uint mask,uint flags);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr h,uint ms);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateFile(string path,uint access,uint share,IntPtr sa,uint creation,uint flags,IntPtr template);
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool SetKernelObjectSecurity(IntPtr handle,uint info,byte[] descriptor);

    static void Check(bool ok) { if(!ok)throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static void Permit(string path, SecurityIdentifier id, FileSystemRights rights, bool folder, bool inherit, bool add) {
        FileSystemInfo item=folder?(FileSystemInfo)new DirectoryInfo(path):new FileInfo(path);
        // A target that is gone keeps no grant here. Continue with the others.
        if(!add&&!item.Exists)return;
        if(!item.Exists || (item.Attributes & FileAttributes.ReparsePoint)!=0)throw new IOException();
        FileSystemSecurity acl=folder?(FileSystemSecurity)Directory.GetAccessControl(path):File.GetAccessControl(path);
        var rule=new FileSystemAccessRule(id,rights,inherit?InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit:InheritanceFlags.None,PropagationFlags.None,AccessControlType.Allow);
        if(add)acl.AddAccessRule(rule);
        else {
            // A successful broker has already revoked its SID. Avoid rewriting
            // unrelated ACLs during the parent's interruption recovery pass.
            bool found=false;
            foreach(FileSystemAccessRule entry in acl.GetAccessRules(true,false,typeof(SecurityIdentifier)))
                if(entry.IdentityReference.Equals(id)){found=true;break;}
            if(!found)return;
            acl.PurgeAccessRules(id);
        }
        if(folder&&!inherit){
            // Set only the opened directory's DACL. A recursive tree update
            // would unnecessarily touch thousands of historical entries.
            IntPtr handle=CreateFile(path,0x40000,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
            Check(handle!=new IntPtr(-1));
            try{Check(SetKernelObjectSecurity(handle,4,acl.GetSecurityDescriptorBinaryForm()));}
            finally{CloseHandle(handle);}
        }
        else if(folder)Directory.SetAccessControl(path,(DirectorySecurity)acl);
        else File.SetAccessControl(path,(FileSecurity)acl);
    }
    static void Guard(IntPtr token,string path) {
        using(WindowsIdentity.Impersonate(token)){
            IntPtr h=CreateFile(path,1,7,IntPtr.Zero,3,0x02000000,IntPtr.Zero);
            if(h!=new IntPtr(-1)){CloseHandle(h);throw new UnauthorizedAccessException();}
            int error=Marshal.GetLastWin32Error();
            if(error!=5 && error!=2 && error!=3)throw new Win32Exception(error);
        }
    }
    static int Run(string[] args,SecurityIdentifier id,uint limit){
        var list=new List<SecurityIdentifier>{id,new SecurityIdentifier("S-1-5-32-545"),new SecurityIdentifier("S-1-1-0"),new SecurityIdentifier("S-1-5-12")};
        var ids=list.ToArray();
        var sids=new Sid[ids.Length];
        IntPtr token,job;
        for(int i=0;i<ids.Length;i++){
            byte[] bytes=new byte[ids[i].BinaryLength];ids[i].GetBinaryForm(bytes,0);
            sids[i].value=Marshal.AllocHGlobal(bytes.Length);Marshal.Copy(bytes,0,sids[i].value,bytes.Length);
        }
        using(var who=WindowsIdentity.GetCurrent())Check(CreateRestrictedToken(who.Token,1,0,IntPtr.Zero,0,IntPtr.Zero,sids.Length,sids,out token));
        foreach(var sid in sids)Marshal.FreeHGlobal(sid.value);
        DefaultAcl(token,id);
        Guard(token,args[3]);
        Guard(token,Path.Combine(args[3],"orchestration","SKILL.md"));
        job=CreateJobObject(IntPtr.Zero,null);Check(job!=IntPtr.Zero);
        var limits=new Limits{flags=0x2000};
        Check(SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(limits)));
        var si=new Startup{desktop=PrivateDesktop(id),cb=Marshal.SizeOf(typeof(Startup)),flags=256,input=GetStdHandle(-10),output=GetStdHandle(-11),error=GetStdHandle(-12)};
        foreach(var handle in new[]{si.input,si.output,si.error})Check(SetHandleInformation(handle,1,1));
        var line=new StringBuilder();
        for(int i=4;i<args.Length;i++){
            string arg=args[i];
            if(arg.Contains("\"")||arg.EndsWith("\\"))throw new ArgumentException();
            line.Append("\""+arg+"\" ");
        }
        ProcessInfo pi;
        Check(CreateProcessAsUser(token,args[4],line,IntPtr.Zero,IntPtr.Zero,true,0x08000004,IntPtr.Zero,Environment.CurrentDirectory,ref si,out pi));
        try {
            Check(AssignProcessToJobObject(job,pi.process));Check(ResumeThread(pi.thread)!=0xffffffff);
            uint wait=WaitForSingleObject(pi.process,limit);
            if(wait==0x102)return 123; // The finally block ends the whole job.
            Check(wait==0);
            uint code;Check(GetExitCodeProcess(pi.process,out code));return (int)code;
        } finally {
            CloseHandle(job);
            if(WaitForSingleObject(pi.process,0)!=0)TerminateProcess(pi.process,1);
            CloseHandle(pi.thread);CloseHandle(pi.process);CloseHandle(token);
        }
    }
    static int Main(string[] args) {
        try {
            var head=System.Text.RegularExpressions.Regex.Match(args[0],@"^(S-1-5-21-\d+-\d+-\d+-1001):([1-9]\d{0,8})$");
            if(!head.Success)return 125;
            var id=new SecurityIdentifier(head.Groups[1].Value);
            uint limit=uint.Parse(head.Groups[2].Value);
            bool releaseOnly=args.Length>5&&args[5]=="--release-only",incomplete=false;
            var revoke=new Stack<Action>();
            try{
                string app=Path.Combine(args[1],"AppData"),local=Path.Combine(app,"Local"),roaming=Path.Combine(app,"Roaming");
                foreach(string file in new[]{args[4],args[1],app,local,roaming,Environment.CurrentDirectory,args[2]}){
                    bool directory=file!=args[4];
                    bool inherit=directory&&file!=args[1]&&file!=app&&file!=local;
                    var rights=inherit?FileSystemRights.Modify:FileSystemRights.ReadAndExecute;
                    if(releaseOnly){
                        // One failure must not leave the remaining grants behind.
                        try{Permit(file,id,rights,directory,inherit,false);}catch{incomplete=true;}
                        continue;
                    }
                    Permit(file,id,rights,directory,inherit,true);
                    revoke.Push(delegate{Permit(file,id,rights,directory,inherit,false);});
                }
                if(releaseOnly)return incomplete?124:0;
                return Run(args,id,limit);
            } finally {
                bool failed=false;
                while(revoke.Count>0)try{revoke.Pop()();}catch{failed=true;}
                if(failed)throw new CleanupFailure();
            }
        } catch(CleanupFailure) {
            return 124;
        } catch(Exception e) {
            var win=e as Win32Exception;
            Console.Error.WriteLine("isolation: "+e.GetType().Name+" "+(win==null?0:win.NativeErrorCode));return 125;
        }
    }
    sealed class CleanupFailure : Exception {}
}
