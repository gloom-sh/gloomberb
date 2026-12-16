// Built with the .NET Framework compiler that ships with Windows.
// Electrobun 2.0.5 starts Bun with a fixed argv and waits for it to exit.
// Each launcher therefore identifies one pipe, even before Bun is ready.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

[assembly: System.Reflection.AssemblyTitle("Gloom")]
[assembly: System.Reflection.AssemblyProduct("Gloom")]

public static class GloomUrlRelay
{
    [DllImport("kernel32.dll")]
    static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int pid);
    [DllImport("user32.dll")]
    static extern bool AllowSetForegroundWindow(int pid);

    static readonly string Bin = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Launcher = Path.Combine(Bin, "launcher.exe");

    public static bool IsLink(string[] args)
    {
        Uri url;
        return args.Length == 2 && args[0] == "--open" &&
            args[1].StartsWith("gloomberb:", StringComparison.OrdinalIgnoreCase) &&
            args[1].IndexOfAny(new[] { '"', '\r', '\n' }) < 0 &&
            Uri.TryCreate(args[1], UriKind.Absolute, out url);
    }

    static bool IsProgram(Process process, string path)
    {
        try {
            return process.SessionId == Process.GetCurrentProcess().SessionId &&
                String.Equals(process.MainModule.FileName, path, StringComparison.OrdinalIgnoreCase);
        } catch (System.ComponentModel.Win32Exception) { return false; }
          catch (InvalidOperationException) { return false; }
    }

    static int FindOrStartLauncher()
    {
        // Serialize the lookup and start for two links clicked together.
        using (var mutex = new Mutex(false, @"Local\GloomUrlLaunch")) {
            try { if (!mutex.WaitOne(10000)) throw new TimeoutException(); }
            catch (AbandonedMutexException) { /* Acquired after a relay exited. */ }
            try {
                foreach (var process in Process.GetProcessesByName("launcher"))
                    if (IsProgram(process, Launcher)) return process.Id;
                return Process.Start(new ProcessStartInfo(Launcher) {
                    UseShellExecute = false, WorkingDirectory = Bin
                }).Id;
            } finally { mutex.ReleaseMutex(); }
        }
    }

    static int Open(string link)
    {
        int launcher = FindOrStartLauncher();
        using (var pipe = new NamedPipeClientStream(".", "gloom-url-" + launcher,
            PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification)) {
            pipe.Connect(60000);
            // Never send a URL to another program that claimed the pipe name.
            int pid;
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid) ||
                !IsProgram(Process.GetProcessById(pid), Path.Combine(Bin, "bun.exe"))) return 1;
            AllowSetForegroundWindow(pid);
            byte[] bytes = Encoding.UTF8.GetBytes(link + "\n");
            if (!pipe.WriteAsync(bytes, 0, bytes.Length).Wait(10000)) return 1;
            var ack = new byte[1];
            var read = pipe.ReadAsync(ack, 0, 1);
            return read.Wait(10000) && read.Result == 1 && ack[0] == 1 ? 0 : 1;
        }
    }

    // Match the installer signature even when its old folder is already gone.
    // A different handler (or a command with other arguments) stays in place.
    public static bool IsGloomRegistration(string label, string marker, string command)
    {
        return label == "URL:Gloom" && marker == "" && command != null &&
            Regex.IsMatch(command, @"\A""[a-z]:\\(?:[^""\\]+\\)+bin\\gloom-url\.exe"" --open ""%1""\z",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    }

    // The launcher writes Apps & features on first start, and the updater
    // replaces it. Restore the uninstall hook and cover upgrades without Inno.
    static void Register()
    {
        const string key = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\com.vincelwt.gloomberb.stable";
        string app = Directory.GetParent(Bin.TrimEnd('\\')).FullName;
        using (var entry = Registry.CurrentUser.OpenSubKey(key, true)) {
            if (entry == null || !String.Equals(entry.GetValue("InstallLocation") as string,
                app, StringComparison.OrdinalIgnoreCase)) return;
            string script = Path.Combine(app, "Resources", "uninstall-url.ps1");
            string powershell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            string command = "\"" + powershell + "\" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"" + script + "\"";
            entry.SetValue("UninstallString", command);
            entry.SetValue("QuietUninstallString", command + " -Quiet");
        }
        RegisterProtocol();
    }

    // Setup runs this before Electrobun has written InstallLocation. On an
    // update, only the running installation verified above can repair a move.
    static void RegisterProtocol()
    {
        const string scheme = @"Software\Classes\gloomberb";
        const string verb = @"shell\open\command";
        string current = "\"" + Path.Combine(Bin, "gloom-url.exe") + "\" --open \"%1\"";
        using (var existing = Registry.CurrentUser.OpenSubKey(scheme)) {
            if (existing != null) {
                using (var open = existing.OpenSubKey(verb, true)) {
                    if (open == null) return;
                    string previous = open.GetValue("") as string;
                    if (previous != current && IsGloomRegistration(existing.GetValue("") as string,
                        existing.GetValue("URL Protocol") as string, previous)) open.SetValue("", current);
                }
                return;
            }
        }
        using (var protocol = Registry.CurrentUser.CreateSubKey(scheme)) {
            protocol.SetValue("", "URL:Gloom");
            protocol.SetValue("URL Protocol", "");
            using (var open = protocol.CreateSubKey(verb)) open.SetValue("", current);
        }
    }

    public static int Main(string[] args)
    {
        try {
            if (args.Length == 1 && args[0] == "--install-protocol") { RegisterProtocol(); return 0; }
            if (args.Length == 1 && args[0] == "--register") { Register(); return 0; }
            return IsLink(args) ? Open(args[1]) : 2;
        } catch (Exception error) {
            Console.Error.WriteLine("Gloom URL relay: " + error.GetType().Name);
            return 1;
        }
    }
}
