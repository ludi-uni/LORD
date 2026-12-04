using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class LordWorkspaceJob {
    const uint Suspended = 4, NoWindow = 0x08000000, KillOnClose = 0x2000, SameAccess = 2;
    [StructLayout(LayoutKind.Sequential)] struct BasicLimit {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorking, MaxWorking;
        public uint ActiveLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct IO { public ulong A,B,C,D,E,F; }
    [StructLayout(LayoutKind.Sequential)] struct Limit { public BasicLimit Basic; public IO Io; public UIntPtr A,B,C,D; }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long A,B,C,D;
        public uint PageFaults, Total, Active, Terminated;
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Startup {
        public uint Size;
        public string Reserved, Desktop, Title;
        public uint X,Y,XSize,YSize,XChars,YChars,Fill,Flags;
        public ushort Show, ReservedLength;
        public IntPtr Reserved2, In, Out, Error;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process, Thread; public uint Pid, Tid; }
    [DllImport("kernel32", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes,string name);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int cls,ref Limit info,uint size);
    [DllImport("kernel32", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int cls,out Accounting info,uint size,IntPtr returned);
    [DllImport("kernel32", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport("kernel32", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
    [DllImport("kernel32", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
    [DllImport("kernel32", SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
    [DllImport("kernel32", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32")] static extern IntPtr GetStdHandle(int n);
    [DllImport("kernel32",SetLastError=true)] static extern bool DuplicateHandle(IntPtr source,IntPtr handle,IntPtr target,out IntPtr copy,uint access,bool inherit,uint options);
    [DllImport("kernel32",SetLastError=true,CharSet=CharSet.Unicode)] static extern bool CreateProcess(string exe,StringBuilder argv,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref Startup s,out ProcessInfo p);
    static void Need(bool yes) { if(!yes)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    static IntPtr Std(int id) { IntPtr p=GetCurrentProcess(),copy;Need(DuplicateHandle(p,GetStdHandle(id),p,out copy,0,true,SameAccess));return copy; }
    static string Quote(string s) {
        var b=new StringBuilder("\"");int slash=0;
        foreach(char c in s){if(c=='\\'){slash++;continue;}if(c=='\"')b.Append('\\',slash*2+1);else b.Append('\\',slash);b.Append(c);slash=0;}
        return b.Append('\\',slash*2).Append('"').ToString();
    }
    static Accounting Count(IntPtr job){Accounting a;Need(QueryInformationJobObject(job,1,out a,(uint)Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero));return a;}
    static void Close(IntPtr handle){if(handle!=IntPtr.Zero)CloseHandle(handle);}
    public static int Run(string exe,string[] args,string cwd,string proof,string nonce,int ms) {
        var clock=Stopwatch.StartNew();var p=new ProcessInfo();var s=new Startup();IntPtr job=IntPtr.Zero;bool assigned=false;
        try {
            job=CreateJobObject(IntPtr.Zero,null);Need(job!=IntPtr.Zero);
            var limits=new Limit();limits.Basic.Flags=KillOnClose;Need(SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(Limit))));
            var line=new StringBuilder(Quote(exe));foreach(var arg in args)line.Append(' ').Append(Quote(arg));
            s.Size=(uint)Marshal.SizeOf(typeof(Startup));s.Flags=0x100;s.In=Std(-10);s.Out=Std(-11);s.Error=Std(-12);
            Need(CreateProcess(exe,line,IntPtr.Zero,IntPtr.Zero,true,Suspended|NoWindow,IntPtr.Zero,cwd,ref s,out p));
            Need(AssignProcessToJobObject(job,p.Process));assigned=true;Need(ResumeThread(p.Thread)!=UInt32.MaxValue);
            bool stopped=false;long stopAt=0;Accounting a;
            while((a=Count(job)).Active!=0){
                if(!stopped&&(clock.ElapsedMilliseconds>=ms||File.Exists(proof+".stop"))){
                    Need(TerminateJobObject(job,124));stopped=true;stopAt=clock.ElapsedMilliseconds;
                }
                if(stopped&&clock.ElapsedMilliseconds>=stopAt+1000)return 125;
                Thread.Sleep(25);
            }
            uint code;Need(GetExitCodeProcess(p.Process,out code));Need(a.Total>0);
            using(var f=new FileStream(proof,FileMode.CreateNew,FileAccess.Write,FileShare.None)){
                var data=Encoding.UTF8.GetBytes("{\"nonce\":\""+nonce+"\",\"pid\":"+p.Pid+",\"total\":"+a.Total+",\"active\":0,\"exitCode\":"+code+",\"stopRequested\":"+(stopped?"true":"false")+"}");f.Write(data,0,data.Length);f.Flush(true);
            }
            return stopped?124:unchecked((int)code);
        } finally {
            if(!assigned&&p.Process!=IntPtr.Zero)TerminateProcess(p.Process,125);
            Close(job);Close(p.Thread);Close(p.Process);Close(s.In);Close(s.Out);Close(s.Error);
        }
    }
}
