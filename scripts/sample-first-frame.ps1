$ErrorActionPreference = "Stop"
$env:GLOOMBERB_NO_TELEMETRY = "1"
$env:DO_NOT_TRACK = "1"
$env:ELECTROBUN_CONSOLE = "1"
$env:GLOOMBERB_HOME = "$env:RUNNER_TEMP\profile"
$Folder = "$env:RUNNER_TEMP\installed"
$Bin = "$Folder\bin"
$Out = (New-Item -ItemType Directory -Force frames).FullName
$Setup = Get-ChildItem artifacts -Filter stable-win-x64-GloomSetup.exe | Select-Object -First 1
$Install = Start-Process -FilePath $Setup.FullName -ArgumentList @("/VERYSILENT","/SUPPRESSMSGBOXES","/NORESTART","/CURRENTUSER","/DIR=`"$Folder`"") -Wait -PassThru
if ($Install.ExitCode) { throw "Installer failed" }
$Path = "$Folder\Resources\version.json"
$Info = Get-Content $Path -Raw | ConvertFrom-Json
$Info.channel = "dev"
$Info.baseUrl = ""
[IO.File]::WriteAllText($Path, ($Info | ConvertTo-Json -Depth 8))
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Frames {
    delegate bool Callback(IntPtr h, IntPtr data);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string cls,string title);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder s,int size);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out Rectangle r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h,ref Point p);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h,Callback cb,IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr GetClassLongPtrW(IntPtr h,int index);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    public static void Prime() {
        SetProcessDPIAware();
        using(var b=new Bitmap(944,672))using(Graphics g=Graphics.FromImage(b))g.CopyFromScreen(Point.Empty,Point.Empty,b.Size);
    }
    public static void Run(string path,Stopwatch t,bool stalled) {
        SetProcessDPIAware();
        var log = new StringBuilder("ms,copyMs,focus,hostBrush,children,center,white,total,colors\r\n");
        long first=-1, drawn=-1, lastShot=-1;
        string last="";
        var shots=new Dictionary<string,Bitmap>();
        while(t.ElapsedMilliseconds<45000) {
            Thread.Sleep(10);
            var h=FindWindow("BasicWindowClass","Gloom");
            if(h==IntPtr.Zero || !IsWindowVisible(h)) continue;
            Rectangle r; Point p=new Point();
            if(!GetClientRect(h,out r)||!ClientToScreen(h,ref p)||r.Width<80||r.Height<80) continue;
            long ms=t.ElapsedMilliseconds;
            if(first<0)first=ms;
            var children = new List<string>();
            EnumChildWindows(h,delegate(IntPtr child,IntPtr dummy){
                StringBuilder s=new StringBuilder(256);
                GetClassName(child,s,256);
                children.Add(s.ToString()+(IsWindowVisible(child)?"+":"-")+GetClassLongPtrW(child,-10));
                return true;
            },IntPtr.Zero);
            string classes=String.Join(" ",children.ToArray());
            using(var b=new Bitmap(r.Width,r.Height)) {
                using(Graphics g=Graphics.FromImage(b))g.CopyFromScreen(p,Point.Empty,r.Size);
                long copied=t.ElapsedMilliseconds;
                int white=0,total=0;
                var colors=new HashSet<int>();
                for(int y=8;y<r.Height-8;y+=5) for(int x=8;x<r.Width-8;x+=5) {
                    var c=b.GetPixel(x,y);
                    if(c.R>=245&&c.G>=245&&c.B>=245)white++;
                    colors.Add(c.ToArgb());total++;
                }
                string center=b.GetPixel(r.Width/2,r.Height/2).Name;
                log.AppendLine(String.Join(",",ms,copied-ms,GetForegroundWindow()==h,GetClassLongPtrW(h,-10),classes,center,white,total,colors.Count));
                if(colors.Count>=32 && ms-first>=150 && classes.Contains("Chrome_WidgetWin") && drawn<0)drawn=ms;
                string key=classes+center+(colors.Count>=32?"content":colors.Count.ToString());
                if(shots.Count<32 && (last!=key || ms-lastShot>=1000 || ms-first<100 || (drawn>=0 && ms-drawn>=700))){
                    shots.Add(path+"-"+ms+".png",new Bitmap(b));lastShot=ms;
                }
                last=key;
            }
            if(stalled ? ms-first>10000 : drawn>=0 && ms-drawn>=700)break;
        }
        File.WriteAllText(path+".csv",log.ToString());
        foreach(var shot in shots) { shot.Value.Save(shot.Key,ImageFormat.Png);shot.Value.Dispose(); }
        Console.WriteLine("{0} first {1} content {2}",path,first,drawn);
        if(first<0)throw new Exception("No visible window");
    }
}
'@
[Frames]::Prime()
foreach ($Case in "cold","warm","control1","new1","new2","control2","control3","new3","light","stall") {
  if ($Case -eq "control1") {
    Copy-Item "$Folder\Resources" "$env:RUNNER_TEMP\new" -Recurse
    $Control = Start-Process -FilePath "control\stable-win-x64-GloomSetup.exe" -ArgumentList @("/VERYSILENT","/SUPPRESSMSGBOXES","/NORESTART","/CURRENTUSER","/DIR=`"$Folder`"") -Wait -PassThru
    if ($Control.ExitCode) { throw "Control install failed" }
    $Current = "control"
    [IO.File]::WriteAllText($Path, ($Info | ConvertTo-Json -Depth 8))
  }
  if ($Case -match '^(control|new)[0-9]$') {
    $Next = $Matches[1]
    if ($Next -ne $Current) {
      Move-Item "$Folder\Resources" "$env:RUNNER_TEMP\$Current"
      Move-Item "$env:RUNNER_TEMP\$Next" "$Folder\Resources"
      $Current = $Next
    }
  }
  if ($Case -eq "light") {
    [IO.File]::WriteAllText("$env:GLOOMBERB_HOME\desktop-boot-frame.json", '{"build":"test","width":944,"height":672,"html":"","rootStyle":"--gloom-bg: #fdf6e3;","bodyStyle":""}')
    $ConfigPath = "$env:GLOOMBERB_HOME\config.json"
    $Config = Get-Content $ConfigPath -Raw | ConvertFrom-Json
    $Config | Add-Member -NotePropertyName theme -NotePropertyValue "solarized-light" -Force
    [IO.File]::WriteAllText($ConfigPath, ($Config | ConvertTo-Json -Depth 100))
  }
  if ($Case -eq "stall") {
    $env:GLOOMBERB_HOME = "$env:RUNNER_TEMP\empty"
    $Page = "$Folder\Resources\app\views\mainview\index.html"
    [IO.File]::WriteAllText($Page, '<!doctype html><script>while(true){}</script>')
  }
  $Clock = [Diagnostics.Stopwatch]::StartNew()
  $App = Start-Process -FilePath "$Bin\launcher.exe" -WorkingDirectory $Bin -PassThru -RedirectStandardOutput "$Out\$Case.out" -RedirectStandardError "$Out\$Case.err"
  try {
    [Frames]::Run("$Out\$Case", $Clock, ($Case -eq "stall"))
  } finally {
    if (!$App.HasExited) { taskkill /PID $App.Id /T /F }
    Start-Sleep -Milliseconds 800
  }
}
