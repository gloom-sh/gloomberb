// Built with the .NET Framework compiler that ships with Windows.
// Puts an unpacked update in the installed app's place once the app has quit
// (bun/desktop/update-install.ts starts it, from a scheduled task). Windows has
// no way to swap two folders in one step, so this moves both, and until the
// second move is done a RunOnce entry puts the old app back at the next sign-in.
// The setup and the uninstaller wait for this program, and it does nothing while
// one of them is at work (windows-installer.iss, uninstall-url.ps1).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("Gloom")]
[assembly: System.Reflection.AssemblyProduct("Gloom")]

public static class GloomUpdateSwap
{
    const string RunOnceKey = @"Software\Microsoft\Windows\CurrentVersion\RunOnce";
    const string RunOnceName = "GloomUpdate";
    const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\com.vincelwt.gloomberb.stable";

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry
    {
        public uint Size, Usage, Id;
        public IntPtr Heap;
        public uint Module, Threads, Parent;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string File;
    }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref uint length);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    static string id, log, record;

    // A setup or an uninstall, which replace the app's files themselves.
    static bool SetupRuns()
    {
        Mutex setup;
        if (!Mutex.TryOpenExisting("GloomSetup", out setup)) return false;
        setup.Dispose();
        return true;
    }

    // The app stopped waiting and wrote down an outcome, or a setup or an
    // uninstall took the update back.
    static bool CalledOff()
    {
        if (SetupRuns()) return true;
        try {
            Match run = Regex.Match(File.ReadAllText(record), "\"id\":\"" + Regex.Escape(id) + "\"[^}]*}");
            return !run.Success || run.Value.Contains("\"outcome\"");
        } catch (FileNotFoundException) { return true; }
          catch (DirectoryNotFoundException) { return true; }
          catch (IOException) { return false; }
    }

    static void Write(string step)
    {
        for (int attempt = 0; attempt < 20; attempt++) {
            try { File.AppendAllText(log, id + " " + step + "\n"); return; }
            catch (IOException) { Thread.Sleep(50); }
        }
    }

    // Every process with its parent and, where this user may ask, its program.
    static List<KeyValuePair<uint, KeyValuePair<uint, string>>> Processes()
    {
        var found = new List<KeyValuePair<uint, KeyValuePair<uint, string>>>();
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == new IntPtr(-1)) return found;
        try {
            var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
            for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) {
                string path = "";
                IntPtr process = OpenProcess(0x1000, false, entry.Id);
                if (process != IntPtr.Zero) {
                    var buffer = new StringBuilder(1024);
                    uint length = 1024;
                    if (QueryFullProcessImageNameW(process, 0, buffer, ref length)) path = buffer.ToString();
                    CloseHandle(process);
                }
                found.Add(new KeyValuePair<uint, KeyValuePair<uint, string>>(entry.Id, new KeyValuePair<uint, string>(entry.Parent, path)));
            }
        } finally { CloseHandle(snapshot); }
        return found;
    }

    // The programs that run from the app's folder, without those of `except`:
    // the launcher that started it, and everything started from there. Null once
    // `except` has ended, when nothing tells which of those left are its own.
    static List<string> RunningFrom(string app, uint except)
    {
        var all = Processes();
        string inside = app + "\\";
        Func<string, bool> isInside = path => path.StartsWith(inside, StringComparison.OrdinalIgnoreCase);
        var own = new HashSet<uint>();
        if (except != 0) {
            if (!all.Any(process => process.Key == except)) return null;
            own.Add(except);
            foreach (var process in all)
                if (process.Key == except && all.Any(parent => parent.Key == process.Value.Key && isInside(parent.Value.Value))) own.Add(process.Value.Key);
            for (int before = 0; before != own.Count;) {
                before = own.Count;
                foreach (var process in all) if (own.Contains(process.Value.Key)) own.Add(process.Key);
            }
        }
        return all.Where(process => !own.Contains(process.Key) && isInside(process.Value.Value)).Select(process => process.Value.Value).ToList();
    }

    static bool WaitUntil(int milliseconds, Func<bool> done)
    {
        var clock = Stopwatch.StartNew();
        while (!done()) {
            if (clock.ElapsedMilliseconds > milliseconds) return false;
            Thread.Sleep(100);
        }
        return true;
    }

    // A virus scanner or the indexer holds a new folder for a moment, so a move
    // that is refused is tried again, until `stop` says there is no use.
    static Exception Move(string from, string to, int milliseconds, Func<bool> stop = null)
    {
        Exception failure = null;
        bool moved = false;
        WaitUntil(milliseconds, () => {
            if (stop != null && stop()) { failure = failure ?? new OperationCanceledException(); return true; }
            try { Directory.Move(from, to); moved = true; return true; }
            catch (IOException error) { failure = error; }
            catch (UnauthorizedAccessException error) { failure = error; }
            return false;
        });
        return moved ? null : failure;
    }

    static string Step(Exception error)
    {
        if (error is DirectoryNotFoundException) return "staged_missing";
        // Moving a folder with an open file in it is refused as access denied.
        return "file_in_use";
    }

    static void Install(string app, string folder, string trigger, uint pid)
    {
        bool restart = trigger == "restart";
        if (CalledOff()) return;
        if (!Directory.Exists(folder)) { Write("failed staged_missing"); return; }
        // A second copy or a terminal session: their version's files stay where they are.
        // Once the app has ended its launcher may still be ending, which the wait below sees through.
        List<string> others = RunningFrom(app, pid);
        if (!restart && others != null && others.Count > 0) { Write("failed app_in_use"); return; }
        Write("started " + Process.GetCurrentProcess().Id);

        Process old = null;
        try { old = Process.GetProcessById((int)pid); } catch (ArgumentException) { /* It has quit. */ }
        bool exited = old == null;
        while (!exited && !CalledOff()) {
            exited = old.WaitForExit(250);
            if (!exited && (DateTime.Now - Process.GetCurrentProcess().StartTime).TotalSeconds > 120) break;
        }
        if (!exited && CalledOff()) return;
        if (!exited) { Write("failed app_still_running"); return; }
        // Its launcher and its page's processes end just after it. What stays is not its own.
        bool alone = WaitUntil(restart ? 3000 : 10000, () => RunningFrom(app, 0).Count == 0 || CalledOff());
        if (CalledOff()) return;
        if (!alone && !restart) { Write("failed app_in_use"); return; }

        // Nothing may still hold the new folder once the old one is out of the way.
        string moving = folder + "-old";
        Exception held = Move(folder, moving, 20000, CalledOff);
        if (CalledOff()) { if (held == null) Move(moving, folder, 20000); return; }
        if (held != null) { Write("failed " + Step(held)); return; }
        held = Move(moving, folder, 20000);
        if (held != null) { Write("failed " + Step(held)); return; }
        if (CalledOff()) return;

        string aside = Path.Combine(Path.GetDirectoryName(folder), "previous-" + id);
        SetRecovery(Path.GetFileName(aside));
        try {
            held = Move(app, aside, 30000, CalledOff);
            if (held != null) { if (!CalledOff()) Write("failed " + Step(held)); return; }
            Write("moving");
            held = Move(folder, app, 10000);
            if (held != null) {
                Exception stuck = Move(aside, app, 120000);
                Write("failed " + Step(held));
                if (stuck != null) throw stuck;
                return;
            }
            Write("installed");
        } finally {
            if (Directory.Exists(app)) SetRecovery(null);
        }
        RefreshRegistration(app);
    }

    // Until this is taken back, the next sign-in puts the old app in place again.
    // It names the folder this install moves it to, the one copy sure to be whole:
    // what is left of an earlier one may be half deleted.
    static void SetRecovery(string aside)
    {
        using (var key = Registry.CurrentUser.CreateSubKey(RunOnceKey)) {
            if (aside != null) key.SetValue(RunOnceName, "\"" + Process.GetCurrentProcess().MainModule.FileName + "\" --recover " + aside);
            else key.DeleteValue(RunOnceName, false);
            key.Flush();
        }
    }

    // This program sits in the update folder, beside the app's.
    static int Recover(string aside)
    {
        string updates = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        string app = Path.Combine(Path.GetDirectoryName(updates), "app"), whole = Path.Combine(updates, aside);
        if (Directory.Exists(app)) return 0;
        if (!Regex.IsMatch(aside, "^previous-[0-9a-z]+-[0-9a-z]+$")) return 2;
        foreach (string file in new[] { @"bin\launcher.exe", @"bin\bun.exe", @"Resources\version.json", @"Resources\main.js" })
            if (!File.Exists(Path.Combine(whole, file))) return 1;
        return Move(whole, app, 60000) == null ? 0 : 1;
    }

    // Apps & features shows the version Electrobun's manager records there.
    static void RefreshRegistration(string app)
    {
        try {
            var info = new ProcessStartInfo(Path.Combine(app, "Resources", "uninstall"), "--refresh-registration --quiet") { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetPathRoot(app) };
            using (var manager = Process.Start(info)) {
                if (manager.WaitForExit(30000) && manager.ExitCode == 0) return;
            }
        } catch (System.ComponentModel.Win32Exception) { /* Recorded below instead. */ }
        // It refuses once the Desktop folder moved, as OneDrive's backup does.
        string version = Regex.Match(File.ReadAllText(Path.Combine(app, "Resources", "version.json")), "\"version\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;
        using (var entry = Registry.CurrentUser.OpenSubKey(UninstallKey, true))
            if (entry != null && version != "") entry.SetValue("DisplayVersion", version);
    }

    static void Open(string app, string home)
    {
        string bin = Path.Combine(app, "bin");
        string launcher = Path.Combine(bin, "launcher.exe");
        // Opened by hand meanwhile: once is enough.
        if (RunningFrom(app, 0).Any(path => String.Equals(path, launcher, StringComparison.OrdinalIgnoreCase))) return;
        var info = new ProcessStartInfo(launcher) { UseShellExecute = false, WorkingDirectory = bin };
        if (home != null) info.EnvironmentVariables["GLOOMBERB_HOME"] = home;
        Process.Start(info);
    }

    public static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "--recover") return Recover(args[1]);
        if (args.Length < 1 || args[0] != "--install") return 2;
        var options = new Dictionary<string, string>();
        for (int index = 1; index + 1 < args.Length; index += 2) options[args[index]] = args[index + 1];
        string app = Path.GetFullPath(options["--app"]), folder = Path.GetFullPath(options["--folder"]), trigger = options["--trigger"];
        id = options["--id"];
        log = options["--log"];
        record = options["--record"];
        // Only ever an install's app folder and an update unpacked in its update folder.
        if (Path.Combine(Path.GetDirectoryName(app), "self-extraction") != Path.GetDirectoryName(folder) || !Path.GetFileName(folder).StartsWith("update-")) return 2;
        uint pid = UInt32.Parse(options["--pid"]);
        string home;
        options.TryGetValue("--home", out home);
        Directory.SetCurrentDirectory(Path.GetPathRoot(app));
        try {
            // One at a time: a second one finds the app busy.
            using (var mutex = new Mutex(false, "GloomUpdateSwap")) {
                bool mine;
                try { mine = mutex.WaitOne(1000); } catch (AbandonedMutexException) { mine = true; }
                if (!mine) { Write("failed app_in_use"); return 1; }
                try { Install(app, folder, trigger, pid); }
                finally { mutex.ReleaseMutex(); }
            }
        } catch (Exception error) {
            Console.Error.WriteLine("Gloom update: " + error.GetType().Name);
            Write("failed " + (error is UnauthorizedAccessException ? "permission_denied" : "unknown"));
        } finally {
            // The app asked to come back, on whichever version is in place now.
            try { if (trigger != "quit" && HasExited(pid) && !SetupRuns()) Open(app, home); }
            catch (System.ComponentModel.Win32Exception) { Write("could not open the app"); }
            try {
                Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "schtasks.exe"), "/delete /tn GloomUpdate-" + id + " /f") { UseShellExecute = false, CreateNoWindow = true });
            } catch (System.ComponentModel.Win32Exception) { /* A task without a trigger does nothing. */ }
        }
        return 0;
    }

    static bool HasExited(uint pid)
    {
        try { return Process.GetProcessById((int)pid).HasExited; } catch (ArgumentException) { return true; }
    }
}
