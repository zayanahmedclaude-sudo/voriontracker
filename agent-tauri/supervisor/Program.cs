using System.ComponentModel;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

if (args.Contains("--install")) { try { await AdminActions.Install(args); } catch(Exception error) { Console.Error.WriteLine(error.Message); Environment.ExitCode=1; } return; }
// "Stop HourKeepr" shortcut: always asks for an administrator's user
// name AND password (a UAC Yes/No click is not enough) and lets the service
// verify them. Runs without elevation.
if (args.Contains("--stop")) { Environment.ExitCode = AdminStopClient.Run(); return; }
if (args.Contains("--start")) { AdminActions.Elevate("--start-elevated"); return; }
if (args.Contains("--start-elevated")) { AdminActions.RequireAdministrator(); AdminActions.RunSc("config", AppConstants.ServiceName, "start=", "delayed-auto"); AdminActions.RunSc("start", AppConstants.ServiceName); return; }
if (args.Contains("--uninstall")) { AdminActions.Elevate("--uninstall-elevated"); return; }
if (args.Contains("--stop-elevated")) { AdminActions.RequireAdministrator(); AdminActions.RunSc("config", AppConstants.ServiceName, "start=", "disabled"); AdminActions.RunSc("stop", AppConstants.ServiceName); return; }
if (args.Contains("--backup-update")) { try { AdminActions.RequireAdministrator(); AdminActions.StopForUpdate(args); UpgradeBackup.Save(); } catch(Exception error) { Console.Error.WriteLine(error.Message); Environment.ExitCode=1; } return; }
if (args.Contains("--prepare-update")) { AdminActions.RequireAdministrator(); AdminActions.StopService(); return; }
// Full uninstall (Control Panel): remove the service, revoke this computer's
// enrollment on the server, delete every local credential, and sign out every
// Windows user's tracker session. Updates use --prepare-update instead and
// keep all of this.
if (args.Contains("--uninstall-elevated")) {
  AdminActions.RequireAdministrator();
  try { AdminActions.RunSc("stop", AppConstants.ServiceName); } catch { }
  try { AdminActions.RunSc("delete", AppConstants.ServiceName); } catch { }
  Unenroll.KillInstalledAgent();
  await Unenroll.RevokeOnServer();
  try { QueueStore.DeleteAll(); } catch { }
  try { SecretStore.Delete(); } catch { }
  try { UpgradeBackup.Complete(); } catch { }
  Unenroll.SignOutAllUsers();
  return;
}

var agentIndex = Array.IndexOf(args, "--agent");
if (agentIndex < 0 || agentIndex + 1 >= args.Length) throw new ArgumentException("--agent path is required");
var builder = Host.CreateApplicationBuilder(args);
builder.Services.AddWindowsService(options => options.ServiceName = AppConstants.ServiceName);
builder.Services.AddSingleton(new SupervisorOptions(Path.GetFullPath(args[agentIndex + 1])));
builder.Services.AddHostedService<SupervisorWorker>();
await builder.Build().RunAsync();

sealed record SupervisorOptions(string AgentPath);
static class AppConstants { public const string ServiceName = "VorionTrackerSupervisor"; }

sealed class SupervisorWorker(SupervisorOptions options, ILogger<SupervisorWorker> logger, IHostApplicationLifetime lifetime) : BackgroundService {
  readonly object gate = new(); Process? agent; volatile bool adminStopped; DateTime lastHeartbeat = DateTime.MinValue; DateTime launchedAt = DateTime.MinValue; DateTime nextLaunchAt = DateTime.MinValue; DateTime updateWindowUntil = DateTime.MinValue; int expectedPid; int expectedSessionId = -1; int crashCount; long missingSessionSince; long lastHeartbeatWarning; int pendingSessionId = -1; long pendingSessionSince;
  protected override async Task ExecuteAsync(CancellationToken stoppingToken) {
    var pipeTask = RunPipeLoop(stoppingToken);
    while (!stoppingToken.IsCancellationRequested) {
      try {
      {
        var activeSessionId = InteractiveProcess.GetActiveSessionId();
        if (activeSessionId < 0) {
          // Lock/unlock and RDP transitions can briefly report no session.
          if (missingSessionSince == 0) missingSessionSince = Environment.TickCount64;
          if (Environment.TickCount64 - missingSessionSince < 30_000) {
            await Task.Delay(2000, stoppingToken); continue;
          }
          bool wasRunning; lock (gate) wasRunning = agent != null;
          if (wasRunning) { logger.LogInformation("No active interactive Windows session; stopping capture process"); StopAgent(); }
          crashCount=0; nextLaunchAt=DateTime.MinValue;
          await Task.Delay(2000, stoppingToken); continue;
        }
        missingSessionSince = 0;
        int currentSession; lock(gate) currentSession=expectedSessionId;
        if (currentSession>=0 && activeSessionId!=currentSession) {
          if (pendingSessionId!=activeSessionId) { pendingSessionId=activeSessionId; pendingSessionSince=Environment.TickCount64; }
          // Session enumeration can fluctuate during unlock, RDP, or fast switching.
          if (Environment.TickCount64-pendingSessionSince<15_000) {
            await Task.Delay(2000,stoppingToken); continue;
          }
        } else { pendingSessionId=-1; pendingSessionSince=0; }
        bool restart; bool sessionChanged; bool heartbeatDelayed; string restartReason;
        lock (gate) {
          sessionChanged=expectedSessionId>=0&&expectedSessionId!=activeSessionId;
          // IPC delay is not proof of a process crash. Never kill a live agent
          // solely because queue work, sleep, or a pipe outage delayed its beat.
          restartReason=agent==null ? "agent_missing" : agent.HasExited ? "process_exited" : sessionChanged ? "windows_session_changed" : "";
          restart=restartReason.Length>0;
          heartbeatDelayed=!restart&&lastHeartbeat!=DateTime.MinValue&&DateTime.UtcNow-launchedAt>TimeSpan.FromSeconds(60)&&DateTime.UtcNow-lastHeartbeat>TimeSpan.FromSeconds(30);
        }
        if (heartbeatDelayed && Environment.TickCount64-lastHeartbeatWarning>=60_000) {
          lastHeartbeatWarning=Environment.TickCount64;
          logger.LogWarning("Agent heartbeat delayed; keeping live PID {Pid} running while IPC recovers",expectedPid);
        }
        bool updateInProgress; lock(gate) updateInProgress=DateTime.UtcNow<updateWindowUntil;
        if (adminStopped) { await Task.Delay(2000, stoppingToken); continue; }
        if (restart && !updateInProgress && DateTime.UtcNow >= nextLaunchAt) {
          var lifetime = launchedAt == DateTime.MinValue ? TimeSpan.Zero : DateTime.UtcNow-launchedAt;
          crashCount = sessionChanged||launchedAt==DateTime.MinValue||lifetime>=TimeSpan.FromMinutes(5) ? 0 : Math.Min(crashCount+1, 6);
          var delay = crashCount==0 ? TimeSpan.Zero : TimeSpan.FromSeconds(Math.Min(60, Math.Pow(2, Math.Max(1, crashCount))));
          lock(gate) {
            if(agent is {HasExited:true}) logger.LogWarning("Agent process exited: PID {Pid}; exit code {ExitCode}",expectedPid,agent.ExitCode);
          }
          logger.LogWarning("Agent restart requested: {Reason}; PID {Pid}; lifetime {LifetimeSeconds}s",restartReason,expectedPid,lifetime.TotalSeconds);
          StopAgent(); nextLaunchAt=DateTime.UtcNow+delay;
          if(delay>TimeSpan.Zero){logger.LogWarning("Capture process unavailable; restart attempt {Attempt} in {Delay}s",crashCount,delay.TotalSeconds);await Task.Delay(delay, stoppingToken);}
          // Session and update state may change during restart backoff.
          lock(gate) updateInProgress=DateTime.UtcNow<updateWindowUntil;
          var launchSession=InteractiveProcess.GetActiveSessionId();
          if (!updateInProgress && launchSession>=0) LaunchAgent(launchSession);
        }
      }
      } catch (Exception e) { logger.LogError(e,"Supervisor iteration failed"); }
      await Task.Delay(2000, stoppingToken);
    }
    await pipeTask;
  }
  void LaunchAgent(int sessionId) {
    if (!File.Exists(options.AgentPath)) throw new FileNotFoundException("Capture agent missing", options.AgentPath);
    // Adopt a manually started copy before launching another Electron instance.
    foreach (var candidate in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(options.AgentPath))) {
      using (candidate) { if (TryAdoptInstalledAgent(candidate.Id)) return; }
    }
    lock (gate) {
    if (agent is {HasExited:false} && expectedSessionId==sessionId) return;
    var pid = InteractiveProcess.Launch(options.AgentPath, "--supervised", sessionId);
    expectedPid=pid; expectedSessionId=sessionId; agent=Process.GetProcessById(pid); lastHeartbeat=DateTime.UtcNow; launchedAt=DateTime.UtcNow; nextLaunchAt=DateTime.MinValue;
    logger.LogInformation("Capture agent launched as PID {Pid} in session {SessionId}",pid,sessionId);
    }
  }
  void StopAgent() { lock(gate){try{if(agent is {HasExited:false})agent.Kill(true);}catch{} agent?.Dispose();agent=null;expectedPid=0;expectedSessionId=-1;lastHeartbeat=DateTime.MinValue;} }
  async Task RunPipeLoop(CancellationToken token) {
    while (!token.IsCancellationRequested) {
      try { await PipeLoop(token); }
      catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
      catch (Exception error) {
        logger.LogError(error, "Supervisor IPC listener failed; reopening pipe");
        try { await Task.Delay(1000, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
      }
    }
  }
  async Task PipeLoop(CancellationToken token) {
    while (!token.IsCancellationRequested) {
      var security=new PipeSecurity(); security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid,null),PipeAccessRights.FullControl,AccessControlType.Allow)); security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid,null),PipeAccessRights.FullControl,AccessControlType.Allow)); security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid,null),PipeAccessRights.ReadWrite,AccessControlType.Allow));
      await using var pipe=NamedPipeServerStreamAcl.Create("vorion-tracker-service",PipeDirection.InOut,1,PipeTransmissionMode.Byte,PipeOptions.Asynchronous,4096,4096,security);
      await pipe.WaitForConnectionAsync(token); Native.GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(),out var clientPid);
      int allowed; lock(gate)allowed=expectedPid;
      // Any local client may ask for an administrator-verified stop; every
      // other command is reserved for the supervised agent process.
      var isAgent=clientPid==(uint)allowed || TryAdoptInstalledAgent((int)clientPid);
      lock(gate) allowed=expectedPid;
      using var reader=new StreamReader(pipe,Encoding.UTF8,false,4096,true); await using var writer=new StreamWriter(pipe,new UTF8Encoding(false),4096,true){AutoFlush=true};
      using var requestTimeout=CancellationTokenSource.CreateLinkedTokenSource(token);requestTimeout.CancelAfter(TimeSpan.FromSeconds(15));var line=await reader.ReadLineAsync(requestTimeout.Token); if(string.IsNullOrWhiteSpace(line))continue;
      string requestId="unknown";
      try { if(line.Length>16*1024*1024)throw new InvalidDataException("Supervisor IPC message is too large");using var doc=JsonDocument.Parse(line); var root=doc.RootElement; requestId=root.GetProperty("id").GetString()??"unknown"; var payload=root.GetProperty("payload"); var command=payload.GetProperty("command").GetString(); object result;
        if(!isAgent && command!="admin-stop" && command!="ping") throw new UnauthorizedAccessException();
        if(command=="admin-stop"){
          var username=payload.TryGetProperty("username",out var u)?u.GetString()??"":"";
          var password=payload.TryGetProperty("password",out var pw)?pw.GetString()??"":"";
          var verdict=AdminGate.Verify(username,password);
          if(!verdict.Ok){logger.LogWarning("Administrator stop refused for account {Account}: {Reason}",username,verdict.Reason);throw new UnauthorizedAccessException(verdict.Message);}
          logger.LogWarning("HourKeepr stopped by administrator account {Account} (client PID {Pid})",username,clientPid);
          adminStopped=true;
          // Stay stopped across reboots until an administrator runs --start.
          try{AdminActions.RunSc("config",AppConstants.ServiceName,"start=","disabled");}catch(Exception e){logger.LogError(e,"Could not disable the supervisor service");}
          _=Task.Run(async()=>{
            // Give the agent time to check out and clean up, then stop.
            for(var i=0;i<30;i++){bool alive;lock(gate)alive=agent is {HasExited:false};if(!alive)break;await Task.Delay(500);}
            StopAgent();
            lifetime.StopApplication();
          });
          result=new{stopped=true};
        }
        else if(command=="agent-heartbeat"){if(payload.GetProperty("pid").GetInt32()!=allowed)throw new UnauthorizedAccessException();int session;lock(gate){lastHeartbeat=DateTime.UtcNow;session=expectedSessionId;}result=new{ok=true,locked=InteractiveProcess.IsSessionLocked(session),adminStopped};}
        else if(command=="get-device-token"){if(payload.GetProperty("pid").GetInt32()!=allowed)throw new UnauthorizedAccessException();var enrollment=SecretStore.Read();result=new{token=enrollment.Token,serverUrl=enrollment.ServerUrl,workspaceId=enrollment.WorkspaceId};}
        else if(command=="queue-upsert"){RequireExpectedPid(payload,allowed);QueueStore.Upsert(payload.GetProperty("record"));result=new{stored=true};}
        else if(command=="queue-list"){RequireExpectedPid(payload,allowed);var limit=payload.TryGetProperty("limit",out var requested)?requested.GetInt32():20;result=new{records=QueueStore.List(Math.Clamp(limit,1,20)),quotaBytes=QueueStore.MaxBytes,maxRecords=QueueStore.MaxRecords};}
        else if(command=="queue-delete"){RequireExpectedPid(payload,allowed);QueueStore.Delete(payload.GetProperty("localId").GetString()??"");result=new{deleted=true};}
        else if(command=="begin-update"){RequireExpectedPid(payload,allowed);lock(gate)updateWindowUntil=DateTime.UtcNow.AddMinutes(10);logger.LogInformation("Agent update window started; automatic process restart is suppressed");result=new{ready=true,until=updateWindowUntil};}
        else if(command=="install-update"){
          // Updates install as SYSTEM, so employees never see an administrator
          // prompt. Only the supervised agent may ask, and only an installer
          // signed with the pinned HourKeepr certificate, not older than the
          // installed app, is run (UpdateInstaller).
          RequireExpectedPid(payload,allowed);
          var source=payload.TryGetProperty("path",out var p)?p.GetString()??"":"";
          var staged=UpdateInstaller.Stage(source,options.AgentPath);
          lock(gate)updateWindowUntil=DateTime.UtcNow.AddMinutes(10);
          var installerPid=UpdateInstaller.Launch(staged);
          logger.LogInformation("Verified update installer started as SYSTEM: {Installer} (PID {Pid})",staged,installerPid);
          result=new{started=true,pid=installerPid};
        }
        else if(command=="ping")result=new{mode="supervisor",ok=true,installUpdate=true}; else throw new InvalidOperationException("Unsupported supervisor command");
        await writer.WriteLineAsync(JsonSerializer.Serialize(new{id=requestId,ok=true,result}).AsMemory(),requestTimeout.Token);
      } catch(Exception e){logger.LogWarning("Rejected supervisor IPC command: {Reason}",e.Message);await writer.WriteLineAsync(JsonSerializer.Serialize(new{id=requestId,ok=false,error=e.Message}).AsMemory(),requestTimeout.Token);}
    }
  }
  bool TryAdoptInstalledAgent(int clientPid) {
    try {
      using var candidate=Process.GetProcessById(clientPid);
      var candidatePath=ProcessIdentity.GetExecutablePath(candidate.Id);
      if (HasAgentParent(candidate)) return false;
      int activeSession = InteractiveProcess.GetActiveSessionId();
      if(activeSession<0||candidate.SessionId!=activeSession||!string.Equals(Path.GetFullPath(candidatePath??""),options.AgentPath,StringComparison.OrdinalIgnoreCase))return false;
      lock(gate){agent?.Dispose();agent=Process.GetProcessById(clientPid);expectedPid=clientPid;expectedSessionId=activeSession;lastHeartbeat=DateTime.UtcNow;launchedAt=DateTime.UtcNow;nextLaunchAt=DateTime.MinValue;}
      logger.LogInformation("Adopted installed capture agent PID {Pid} in session {SessionId}",clientPid,activeSession);
      return true;
    } catch { return false; }
  }
  bool HasAgentParent(Process candidate) {
    // Toolhelp works across integrity levels without reading process command lines.
    var snapshot = Native.CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) return true;
    try {
      var entry = new Native.PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf<Native.PROCESSENTRY32>() };
      if (!Native.Process32First(snapshot, ref entry)) return true;
      do {
        if (entry.th32ProcessID != (uint)candidate.Id) continue;
        try { using var parent = Process.GetProcessById((int)entry.th32ParentProcessID); return string.Equals(ProcessIdentity.GetExecutablePath(parent.Id), options.AgentPath, StringComparison.OrdinalIgnoreCase); }
        catch (ArgumentException) { return false; }
      } while (Native.Process32Next(snapshot, ref entry));
      return true;
    } finally { Native.CloseHandle(snapshot); }
  }
  static void RequireExpectedPid(JsonElement payload,int expectedPid){if(!payload.TryGetProperty("pid",out var pid)||pid.GetInt32()!=expectedPid)throw new UnauthorizedAccessException();}
  public override Task StopAsync(CancellationToken token){StopAgent();return base.StopAsync(token);}
}

static class SecretStore {
  static readonly string Root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),"VorionTracker","secure"); static readonly string FilePath=Path.Combine(Root,"device-token.bin");
  public static void ProtectDirectory(string path){var system=new SecurityIdentifier(WellKnownSidType.LocalSystemSid,null);var admins=new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid,null);var security=new DirectorySecurity();security.SetAccessRuleProtection(true,false);security.AddAccessRule(new FileSystemAccessRule(system,FileSystemRights.FullControl,InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));security.AddAccessRule(new FileSystemAccessRule(admins,FileSystemRights.FullControl,InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));new DirectoryInfo(path).SetAccessControl(security);}
  public static void Write(string token,string serverUrl,string? workspaceId=null){Directory.CreateDirectory(Root);ProtectDirectory(Root);var value=JsonSerializer.Serialize(new Enrollment(token,serverUrl,workspaceId));File.WriteAllBytes(FilePath,ProtectedData.Protect(Encoding.UTF8.GetBytes(value),null,DataProtectionScope.LocalMachine));var fileSecurity=new FileSecurity();fileSecurity.SetAccessRuleProtection(true,false);fileSecurity.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid,null),FileSystemRights.FullControl,AccessControlType.Allow));fileSecurity.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid,null),FileSystemRights.FullControl,AccessControlType.Allow));new FileInfo(FilePath).SetAccessControl(fileSecurity);}
  public static Enrollment Read(){var bytes=File.ReadAllBytes(FilePath);var value=Encoding.UTF8.GetString(ProtectedData.Unprotect(bytes,null,DataProtectionScope.LocalMachine));if(value.StartsWith("vrt_dev_",StringComparison.Ordinal))return new Enrollment(value,"https://api.vorionsystems.com",null);return JsonSerializer.Deserialize<Enrollment>(value)??throw new InvalidDataException("Stored enrollment is invalid");}
  // WorkspaceId: the company this device is enrolled in (Phase 7.4); null in files written before it.
  public sealed record Enrollment(string Token,string ServerUrl,string? WorkspaceId=null);
  public static bool Exists => File.Exists(FilePath);
  public static void Delete(){if(File.Exists(FilePath))File.Delete(FilePath);if(Directory.Exists(Root)&&!Directory.EnumerateFileSystemEntries(Root).Any())Directory.Delete(Root);}
}

static class Unenroll {
  /// Best effort: tells the server to revoke this computer's device credential
  /// so it disappears from active devices. Never blocks uninstall for long.
  public static async Task RevokeOnServer() {
    try {
      if(!SecretStore.Exists) return;
      var enrollment=SecretStore.Read();
      if(string.IsNullOrWhiteSpace(enrollment.Token)||!Uri.TryCreate(enrollment.ServerUrl,UriKind.Absolute,out var baseUri)) return;
      if(baseUri.Scheme!="https"&&!baseUri.IsLoopback) return;
      using var http=new HttpClient(new HttpClientHandler{AllowAutoRedirect=false}){Timeout=TimeSpan.FromSeconds(10)};
      using var request=new HttpRequestMessage(HttpMethod.Delete,new Uri(baseUri,"/api/agent/device"));
      request.Headers.Add("X-Vorion-Device-Token",enrollment.Token);
      using var response=await http.SendAsync(request);
      Console.Error.WriteLine(response.IsSuccessStatusCode?"Device enrollment revoked on the server":$"Server did not revoke the device (HTTP {(int)response.StatusCode})");
    } catch(Exception error) { Console.Error.WriteLine($"Could not revoke the device on the server: {error.Message}"); }
  }

  /// Stops any tracker started outside the service so it cannot rewrite its
  /// store while it is being deleted.
  public static void KillInstalledAgent() {
    var dir=Path.GetDirectoryName(Environment.ProcessPath!)!;
    // "HourKeepr Tracker" since 2.0.1; "Vorion Tracker" before the rename.
    foreach(var name in new[]{"HourKeepr Tracker","Vorion Tracker"}) {
      var agent=Path.Combine(dir,name+".exe");
      foreach(var process in Process.GetProcessesByName(name)) {
        using(process) {
          try {
            if(!string.Equals(ProcessIdentity.GetExecutablePath(process.Id),agent,StringComparison.OrdinalIgnoreCase)) continue;
            process.Kill(true); process.WaitForExit(10000);
          } catch { }
        }
      }
    }
  }

  /// Deletes the tracker's per-user data (saved login token, cached identity,
  /// WebView data) for every Windows profile, including the legacy Electron
  /// folder the agent would otherwise re-import on the next install.
  public static void SignOutAllUsers() {
    var folders=new[]{ @"AppData\Roaming\Vorion Tracker", @"AppData\Roaming\vorion-tracker", @"AppData\Local\com.vorionsystems.vorion-tracker" };
    foreach(var profile in ProfilePaths()) {
      foreach(var relative in folders) {
        var path=Path.Combine(profile,relative);
        try { if(Directory.Exists(path)) Directory.Delete(path,true); }
        catch(Exception error) { Console.Error.WriteLine($"Could not remove {path}: {error.Message}"); }
      }
    }
  }

  static IEnumerable<string> ProfilePaths() {
    var found=new List<string>();
    try {
      using var list=Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList");
      if(list!=null) foreach(var sid in list.GetSubKeyNames()) {
        if(!sid.StartsWith("S-1-5-21-",StringComparison.Ordinal)) continue; // real user accounts only
        using var key=list.OpenSubKey(sid);
        var image=Environment.ExpandEnvironmentVariables(key?.GetValue("ProfileImagePath") as string??"");
        if(image.Length>0&&Directory.Exists(image)&&!found.Contains(image,StringComparer.OrdinalIgnoreCase)) found.Add(image);
      }
    } catch(Exception error) { Console.Error.WriteLine($"Could not list user profiles: {error.Message}"); }
    return found;
  }
}

static class QueueStore {
  public const long MaxBytes=1024L*1024*1024;
  public const int MaxRecords=2000;
  static readonly string Root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),"VorionTracker","secure","screenshot-queue");
  static readonly byte[] Entropy=Encoding.UTF8.GetBytes("VorionTrackerScreenshotQueueV1");
  static string PathFor(string localId){if(!System.Text.RegularExpressions.Regex.IsMatch(localId,"^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$"))throw new InvalidDataException("Invalid queue localId");return Path.Combine(Root,Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(localId)))+".vq");}
  static void EnsureRoot(){Directory.CreateDirectory(Root);SecretStore.ProtectDirectory(Root);}
  public static void Upsert(JsonElement record){Validate(record);EnsureRoot();var localId=record.GetProperty("localId").GetString()!;var path=PathFor(localId);var clear=Encoding.UTF8.GetBytes(record.GetRawText());if(clear.Length>12*1024*1024)throw new InvalidDataException("Queue record exceeds 12 MiB");var encrypted=ProtectedData.Protect(clear,Entropy,DataProtectionScope.LocalMachine);var files=new DirectoryInfo(Root).GetFiles("*.vq");var existing=files.FirstOrDefault(file=>file.FullName.Equals(path,StringComparison.OrdinalIgnoreCase));var projected=files.Sum(file=>file.Length)-(existing?.Length??0)+encrypted.Length;if((existing==null&&files.Length>=MaxRecords)||projected>MaxBytes)throw new IOException("Protected screenshot queue quota reached");var temp=path+"."+Guid.NewGuid().ToString("N")+".tmp";try{using(var stream=new FileStream(temp,FileMode.CreateNew,FileAccess.Write,FileShare.None,4096,FileOptions.WriteThrough)){stream.Write(encrypted);stream.Flush(true);}File.Move(temp,path,true);}finally{if(File.Exists(temp))File.Delete(temp);}}
  public static object[] List(int limit){EnsureRoot();var records=new List<object>();foreach(var file in new DirectoryInfo(Root).GetFiles("*.vq").OrderBy(file=>file.LastWriteTimeUtc).Take(limit)){try{var clear=ProtectedData.Unprotect(File.ReadAllBytes(file.FullName),Entropy,DataProtectionScope.LocalMachine);using var doc=JsonDocument.Parse(clear);Validate(doc.RootElement);records.Add(JsonSerializer.Deserialize<object>(doc.RootElement.GetRawText())!);}catch(Exception error){Console.Error.WriteLine($"[QUEUE] Could not read protected queue record {file.Name}: {error.Message}");}}return records.ToArray();}
  public static void Delete(string localId){EnsureRoot();var path=PathFor(localId);if(File.Exists(path))File.Delete(path);}
  public static void DeleteAll(){if(Directory.Exists(Root))Directory.Delete(Root,true);}
  static void RejectCredentialFields(JsonElement element){if(element.ValueKind==JsonValueKind.Object){foreach(var property in element.EnumerateObject()){var name=property.Name.ToLowerInvariant();if(name.Contains("token")||name.Contains("authorization")||name.Contains("password"))throw new InvalidDataException("Credentials are forbidden in queue records");RejectCredentialFields(property.Value);}}else if(element.ValueKind==JsonValueKind.Array){foreach(var item in element.EnumerateArray())RejectCredentialFields(item);}}
  static void Validate(JsonElement record){if(record.ValueKind!=JsonValueKind.Object)throw new InvalidDataException("Queue record must be an object");RejectCredentialFields(record);var localId=record.GetProperty("localId").GetString()??"";PathFor(localId);if(!record.TryGetProperty("capturedAt",out var captured)||!DateTimeOffset.TryParse(captured.GetString(),out _))throw new InvalidDataException("Invalid capturedAt");var context=record.GetProperty("captureContext").GetString();if(context!="employee_session"&&context!="device_background")throw new InvalidDataException("Invalid capture context");var sessionId=record.TryGetProperty("sessionId",out var session)&&session.ValueKind==JsonValueKind.String?session.GetString():null;var employeeId=record.TryGetProperty("employeeId",out var employee)&&employee.ValueKind==JsonValueKind.String?employee.GetString():null;var deviceId=record.TryGetProperty("deviceRegistrationId",out var device)&&device.ValueKind==JsonValueKind.String?device.GetString():null;if(context=="employee_session"&&(string.IsNullOrWhiteSpace(sessionId)||string.IsNullOrWhiteSpace(employeeId)||!string.IsNullOrWhiteSpace(deviceId)))throw new InvalidDataException("Invalid employee queue provenance");if(context=="device_background"&&(!string.IsNullOrWhiteSpace(sessionId)||!string.IsNullOrWhiteSpace(employeeId)||string.IsNullOrWhiteSpace(deviceId)))throw new InvalidDataException("Invalid device queue provenance");}
}

static class UpgradeBackup {
  static readonly string SecureRoot=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),"VorionTracker","secure");
  static readonly string BackupRoot=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),"VorionTracker","secure-update");
  public static void Save() {
    if(!Directory.Exists(SecureRoot)) return;
    Directory.CreateDirectory(BackupRoot);SecretStore.ProtectDirectory(BackupRoot);
    CopyRecords(SecureRoot,BackupRoot,true);
  }
  public static void Restore() {
    if(!Directory.Exists(BackupRoot)) return;
    Directory.CreateDirectory(SecureRoot);SecretStore.ProtectDirectory(SecureRoot);
    CopyRecords(BackupRoot,SecureRoot,false);
  }
  static void CopyRecords(string source,string target,bool overwrite) {
    var enrollment=Path.Combine(source,"device-token.bin");
    if(File.Exists(enrollment)&&(overwrite||!File.Exists(Path.Combine(target,"device-token.bin")))) File.Copy(enrollment,Path.Combine(target,"device-token.bin"),overwrite);
    var queue=Path.Combine(source,"screenshot-queue");
    if(!Directory.Exists(queue)) return;
    var destination=Path.Combine(target,"screenshot-queue");Directory.CreateDirectory(destination);SecretStore.ProtectDirectory(destination);
    foreach(var file in Directory.EnumerateFiles(queue,"*.vq")) {
      var output=Path.Combine(destination,Path.GetFileName(file));
      if(overwrite||!File.Exists(output)) File.Copy(file,output,overwrite);
    }
  }
  public static void Complete(){if(Directory.Exists(BackupRoot))Directory.Delete(BackupRoot,true);}
}

static class AdminActions {
  public static void StopService() {
    using var service=new ServiceController(AppConstants.ServiceName);
    try { if(service.Status!=ServiceControllerStatus.Stopped){if(service.Status!=ServiceControllerStatus.StopPending)service.Stop();service.WaitForStatus(ServiceControllerStatus.Stopped,TimeSpan.FromSeconds(30));} }
    catch(InvalidOperationException error) when(error.InnerException is Win32Exception native&&native.NativeErrorCode==1060) { }
  }
  public static void StopForUpdate(string[] args) {
    StopService();
    var installed=Path.GetFullPath(Value(args,"--agent"));
    foreach(var process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(installed))) {
      using(process) {
        try {
          var executable=ProcessIdentity.GetExecutablePath(process.Id);
          if(!string.Equals(executable,installed,StringComparison.OrdinalIgnoreCase)) continue;
          // Each matching Electron process is enumerated and verified separately;
          // tree termination needlessly inspects child process internals again.
          process.Kill();
          if(!process.WaitForExit(10000)) throw new System.TimeoutException($"Tracker PID {process.Id} did not exit. Close the tracker and retry setup.");
        }
        catch(InvalidOperationException) { } // Process exited during enumeration.
        catch(Win32Exception) when(process.HasExited) { }
        catch(Win32Exception error) { throw new InvalidOperationException($"Could not stop tracker PID {process.Id} (Windows error {error.NativeErrorCode}). Close the tracker and retry setup.",error); }
      }
    }
  }
  public static void RequireAdministrator(){using var id=WindowsIdentity.GetCurrent();if(!new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator))throw new UnauthorizedAccessException("Administrator elevation is required");}
  public static void Elevate(string action){var exe=Environment.ProcessPath!;Process.Start(new ProcessStartInfo(exe,action){UseShellExecute=true,Verb="runas"})?.WaitForExit();}
  public static async Task Install(string[] args){RequireAdministrator();UpgradeBackup.Restore();var token=Environment.GetEnvironmentVariable("VORION_DEVICE_TOKEN")??"";Environment.SetEnvironmentVariable("VORION_DEVICE_TOKEN",null);var enrollCode=(Environment.GetEnvironmentVariable("VORION_ENROLL_CODE")??"").Trim();Environment.SetEnvironmentVariable("VORION_ENROLL_CODE",null);string? workspaceId=null;var agent=Path.GetFullPath(Value(args,"--agent"));var server=OptionalValue(args,"--server")??"https://api.vorionsystems.com";var employeeName=OptionalValue(args,"--employee-name")?.Trim()??"";if(string.IsNullOrWhiteSpace(employeeName))employeeName=InteractiveProcess.GetActiveSessionUser()??Environment.MachineName;if(string.IsNullOrWhiteSpace(token)&&SecretStore.Exists){var enrollment=SecretStore.Read();token=enrollment.Token;server=enrollment.ServerUrl;workspaceId=enrollment.WorkspaceId??await TryValidateWorkspace(server,token);}else{if(string.IsNullOrWhiteSpace(token))token=await WaitForAdminApproval(server,employeeName,enrollCode);workspaceId=await ValidateEnrollment(server,token);}SecretStore.Write(token,server,workspaceId);var exe=Environment.ProcessPath!;StopService();try{RunSc("delete",AppConstants.ServiceName);Thread.Sleep(1500);}catch{}RunSc("create",AppConstants.ServiceName,"binPath=",$"\"{exe}\" --service --agent \"{agent}\"","start=","delayed-auto","obj=","LocalSystem","DisplayName=","HourKeepr Supervisor");RunSc("description",AppConstants.ServiceName,"Protected supervisor for the HourKeepr desktop app.");RunSc("failure",AppConstants.ServiceName,"reset=","86400","actions=","restart/5000/restart/15000/restart/30000");RunSc("failureflag",AppConstants.ServiceName,"1");RunSc("sdset",AppConstants.ServiceName,"D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWRPLOCRRC;;;IU)");RunSc("start",AppConstants.ServiceName);UpgradeBackup.Complete();}
  static async Task<string> WaitForAdminApproval(string server,string employeeName,string enrollCode=""){if(string.IsNullOrWhiteSpace(employeeName)||employeeName.Length>120)throw new ArgumentException("Employee name is required");if(!Uri.TryCreate(server,UriKind.Absolute,out var baseUri)||baseUri.Scheme!="https"&&!baseUri.IsLoopback)throw new ArgumentException("Enrollment server must use HTTPS");using var rsa=RSA.Create(2048);var publicKey=rsa.ExportSubjectPublicKeyInfoPem();using var http=new HttpClient(new HttpClientHandler{AllowAutoRedirect=false}){Timeout=TimeSpan.FromSeconds(20)};object payload=string.IsNullOrWhiteSpace(enrollCode)?new{deviceName=Environment.MachineName,employeeName,publicKey}:new{deviceName=Environment.MachineName,employeeName,publicKey,enrollmentCode=enrollCode};var content=new StringContent(JsonSerializer.Serialize(payload),Encoding.UTF8,"application/json");using var created=await http.PostAsync(new Uri(baseUri,"/api/agent/device-enrollments"),content);if(!created.IsSuccessStatusCode){var reason=ServerError(await created.Content.ReadAsStringAsync());Console.Error.WriteLine("ENROLL_ERROR: "+(reason??$"Could not request device approval (HTTP {(int)created.StatusCode})"));throw new InvalidOperationException(reason??$"Could not request device approval (HTTP {(int)created.StatusCode})");}using var createdJson=JsonDocument.Parse(await created.Content.ReadAsStringAsync());var id=createdJson.RootElement.GetProperty("request").GetProperty("id").GetString()??throw new InvalidDataException("Enrollment response is invalid");Console.Error.WriteLine($"Waiting for an administrator to approve {Environment.MachineName} for {employeeName} in Dashboard > Devices");var deadline=DateTime.UtcNow.AddMinutes(15);while(DateTime.UtcNow<deadline){await Task.Delay(TimeSpan.FromSeconds(3));using var response=await http.GetAsync(new Uri(baseUri,$"/api/agent/device-enrollments?id={id}"));if(!response.IsSuccessStatusCode)continue;using var json=JsonDocument.Parse(await response.Content.ReadAsStringAsync());var request=json.RootElement.GetProperty("request");var status=request.GetProperty("status").GetString();if(status=="expired")break;if(status!="approved")continue;var encrypted=request.GetProperty("encrypted_token").GetString()??"";var token=Encoding.UTF8.GetString(rsa.Decrypt(Convert.FromBase64String(encrypted),RSAEncryptionPadding.OaepSHA256));await ValidateEnrollment(server,token);return token;}throw new System.TimeoutException("Device approval expired. Run setup again and approve the computer within 15 minutes");}
  static string? ServerError(string body){try{using var doc=JsonDocument.Parse(body);return doc.RootElement.TryGetProperty("error",out var e)&&e.ValueKind==JsonValueKind.String?e.GetString():null;}catch{return null;}}
  static async Task<string?> TryValidateWorkspace(string server,string token){try{return await ValidateEnrollment(server,token);}catch{return null;}}
  static async Task<string?> ValidateEnrollment(string server,string token){if(!Uri.TryCreate(server,UriKind.Absolute,out var baseUri)||baseUri.Scheme!="https"&&!baseUri.IsLoopback)throw new ArgumentException("Enrollment server must use HTTPS");using var http=new HttpClient(new HttpClientHandler{AllowAutoRedirect=false}){Timeout=TimeSpan.FromSeconds(15)};using var request=new HttpRequestMessage(HttpMethod.Get,new Uri(baseUri,"/api/agent/device"));request.Headers.Add("X-Vorion-Device-Token",token);using var response=await http.SendAsync(request);if(!response.IsSuccessStatusCode)throw new UnauthorizedAccessException("Device enrollment token is unknown or revoked");try{using var doc=JsonDocument.Parse(await response.Content.ReadAsStringAsync());var root=doc.RootElement;if(root.TryGetProperty("workspace",out var ws)&&ws.ValueKind==JsonValueKind.Object&&ws.TryGetProperty("id",out var id)&&id.ValueKind==JsonValueKind.String)return id.GetString();if(root.TryGetProperty("device",out var dev)&&dev.TryGetProperty("workspaceId",out var wid)&&wid.ValueKind==JsonValueKind.String)return wid.GetString();}catch{}return null;}
  static string Value(string[] args,string key){var i=Array.IndexOf(args,key);if(i<0||i+1>=args.Length)throw new ArgumentException($"{key} is required");return args[i+1];}
  static string? OptionalValue(string[] args,string key){var i=Array.IndexOf(args,key);return i>=0&&i+1<args.Length?args[i+1]:null;}
  public static void RunSc(params string[] args){var info=new ProcessStartInfo("sc.exe"){UseShellExecute=false};foreach(var arg in args)info.ArgumentList.Add(arg);using var p=Process.Start(info)!;p.WaitForExit();if(p.ExitCode!=0 && !(args[0]=="stop"&&p.ExitCode==1062))throw new Win32Exception(p.ExitCode,$"sc.exe {args[0]} failed");}
}

static class InteractiveProcess {
  public static int GetActiveSessionId(){var console=unchecked((int)Native.WTSGetActiveConsoleSessionId());var active=new List<int>();if(Native.WTSEnumerateSessions(IntPtr.Zero,0,1,out var buffer,out var count)){try{var size=Marshal.SizeOf<Native.WTS_SESSION_INFO>();for(var i=0;i<count;i++){var info=Marshal.PtrToStructure<Native.WTS_SESSION_INFO>(IntPtr.Add(buffer,i*size));if(info.State==Native.WTS_CONNECTSTATE_CLASS.WTSActive)active.Add(info.SessionID);}}finally{Native.WTSFreeMemory(buffer);}}if(active.Contains(console))return console;return active.FirstOrDefault(-1);}
  // Unattended installs carry no employee name; the signed-in Windows user is
  // the best hint for the administrator approving the device.
  public static string? GetActiveSessionUser(){var id=GetActiveSessionId();if(id<0)return null;string? Read(int cls){if(!Native.WTSQuerySessionInformation(IntPtr.Zero,id,cls,out var b,out _)||b==IntPtr.Zero)return null;try{return Marshal.PtrToStringAnsi(b);}finally{Native.WTSFreeMemory(b);}}var user=Read(5);var domain=Read(7);if(string.IsNullOrWhiteSpace(user))return null;return string.IsNullOrWhiteSpace(domain)?user:domain+"\\"+user;}
  public static bool IsSessionLocked(int sessionId){if(sessionId<0||!Native.WTSQuerySessionInformation(IntPtr.Zero,sessionId,25,out var buffer,out var bytes)||buffer==IntPtr.Zero)return true;try{return bytes<16||Marshal.ReadInt32(buffer,0)!=1||Marshal.ReadInt32(buffer,12)==0;}finally{Native.WTSFreeMemory(buffer);}}
  public static int Launch(string exe,string args,int sessionId){if(!Native.WTSQueryUserToken((uint)sessionId,out var token))throw new Win32Exception();IntPtr environment=IntPtr.Zero;try{if(!Native.CreateEnvironmentBlock(out environment,token,false))throw new Win32Exception();var si=new Native.STARTUPINFO{cb=Marshal.SizeOf<Native.STARTUPINFO>(),lpDesktop="winsta0\\default"};if(!Native.CreateProcessAsUser(token,exe,$"\"{exe}\" {args}",IntPtr.Zero,IntPtr.Zero,false,0x00000400,environment,Path.GetDirectoryName(exe),ref si,out var pi))throw new Win32Exception();Native.CloseHandle(pi.hThread);Native.CloseHandle(pi.hProcess);return pi.dwProcessId;}finally{if(environment!=IntPtr.Zero)Native.DestroyEnvironmentBlock(environment);Native.CloseHandle(token);}}
}
static class ProcessIdentity {
  public static string? GetExecutablePath(int pid) {
    // Query the image path without reading the target's module list or memory.
    var handle=Native.OpenProcess(0x1000,false,pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if(handle==IntPtr.Zero) {
      var error=Marshal.GetLastWin32Error();
      if(error==87 || error==1168) return null; // Process no longer exists.
      throw new Win32Exception(error);
    }
    try {
      var path=new StringBuilder(32768);var size=path.Capacity;
      if(Native.QueryFullProcessImageName(handle,0,path,ref size)) return path.ToString();
      var error=Marshal.GetLastWin32Error();
      if(error==87 || error==1168) return null;
      throw new Win32Exception(error);
    } finally { Native.CloseHandle(handle); }
  }
}

/// Verifies Windows administrator credentials as LocalSystem. Accepts local
/// ("user", ".\user"), domain ("DOMAIN\user") and UPN ("user@domain") names.
/// Five failures in fifteen minutes lock the gate for fifteen minutes.
static class AdminGate {
  public sealed record Verdict(bool Ok, string Reason, string Message);
  static readonly object Sync = new();
  static readonly Queue<DateTime> Failures = new();
  const int MaxFailures = 5;
  static readonly TimeSpan Window = TimeSpan.FromMinutes(15);

  public static Verdict Verify(string account, string password) {
    lock (Sync) {
      while (Failures.Count > 0 && DateTime.UtcNow - Failures.Peek() > Window) Failures.Dequeue();
      if (Failures.Count >= MaxFailures) return new(false, "locked_out", "Too many failed attempts. Try again in 15 minutes.");
    }
    var result = Check(account, password);
    if (!result.Ok) lock (Sync) Failures.Enqueue(DateTime.UtcNow);
    return result;
  }

  static Verdict Check(string account, string password) {
    account = account.Trim();
    if (account.Length == 0 || account.Length > 256 || password.Length == 0 || password.Length > 512) return new(false, "invalid_input", "Enter an administrator account and password.");
    string? domain; string user;
    var slash = account.IndexOf('\\');
    if (slash >= 0) { domain = account[..slash]; user = account[(slash + 1)..]; if (domain == ".") domain = "."; }
    else if (account.Contains('@')) { domain = null; user = account; }
    else { domain = "."; user = account; }
    if (!Native.LogonUser(user, domain, password, 3 /* LOGON32_LOGON_NETWORK */, 0, out var token)) {
      return new(false, "logon_failed", "Incorrect administrator account or password.");
    }
    try {
      using var identity = new WindowsIdentity(token);
      const string admins = "S-1-5-32-544";
      // UAC filters an administrator's network token, leaving the group as
      // deny-only; membership is what matters here.
      var isAdmin = identity.Groups?.Any(g => g.Value == admins) == true
        || identity.Claims.Any(c => c.Type == System.Security.Claims.ClaimTypes.DenyOnlySid && c.Value == admins);
      return isAdmin ? new(true, "ok", "") : new(false, "not_admin", "That account is not an administrator of this computer.");
    } finally { Native.CloseHandle(token); }
  }
}

/// Start-menu "Stop HourKeepr": Windows credential prompt → service.
static class AdminStopClient {
  public static int Run() {
    var (user, password) = CredentialPrompt.Ask("Stop HourKeepr", "Enter the user name and password of an administrator of this computer to stop HourKeepr. This attempt is recorded.");
    if (user == null) return 1;
    try {
      using var pipe = new NamedPipeClientStream(".", "vorion-tracker-service", PipeDirection.InOut);
      pipe.Connect(10_000);
      using var writer = new StreamWriter(pipe, new UTF8Encoding(false), 4096, true) { AutoFlush = true };
      using var reader = new StreamReader(pipe, Encoding.UTF8, false, 4096, true);
      var id = Guid.NewGuid().ToString("N");
      writer.WriteLine(JsonSerializer.Serialize(new { id, payload = new { command = "admin-stop", username = user, password } }));
      var line = reader.ReadLine() ?? "";
      using var doc = JsonDocument.Parse(line);
      var ok = doc.RootElement.GetProperty("ok").GetBoolean();
      var error = doc.RootElement.TryGetProperty("error", out var e) ? e.GetString() : null;
      Native.MessageBox(IntPtr.Zero, ok ? "HourKeepr is stopping. It stays off until an administrator starts it again." : (error ?? "The credentials were not accepted."), "HourKeepr", ok ? 0x40u : 0x10u);
      return ok ? 0 : 1;
    } catch (Exception error) {
      Native.MessageBox(IntPtr.Zero, $"The HourKeepr supervisor service could not be reached: {error.Message}", "HourKeepr", 0x10u);
      return 1;
    } finally { password = ""; }
  }
}

static class CredentialPrompt {
  public static (string? User, string Password) Ask(string caption, string message) {
    var info = new Native.CREDUI_INFO { cbSize = Marshal.SizeOf<Native.CREDUI_INFO>(), pszCaptionText = caption, pszMessageText = message };
    uint package = 0; var save = false;
    var rc = Native.CredUIPromptForWindowsCredentials(ref info, 0, ref package, IntPtr.Zero, 0, out var outBuf, out var outSize, ref save, 0x1 /* CREDUIWIN_GENERIC */);
    if (rc != 0) return (null, "");
    try {
      var user = new StringBuilder(513); var domain = new StringBuilder(337); var pass = new StringBuilder(513);
      int userLen = user.Capacity, domainLen = domain.Capacity, passLen = pass.Capacity;
      if (!Native.CredUnPackAuthenticationBuffer(0, outBuf, outSize, user, ref userLen, domain, ref domainLen, pass, ref passLen)) return (null, "");
      var userText = user.ToString();
      var name = domain.Length > 0 && !userText.Contains('\\') ? $"{domain}\\{userText}" : userText;
      return (name, pass.ToString());
    } finally {
      Native.ZeroMemory(outBuf, (UIntPtr)outSize);
      Native.CoTaskMemFree(outBuf);
    }
  }
}

static class Native {
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool LogonUser(string user, string? domain, string password, int logonType, int provider, out IntPtr token);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct CREDUI_INFO { public int cbSize; public IntPtr hwndParent; public string pszMessageText; public string pszCaptionText; public IntPtr hbmBanner; }
  [DllImport("credui.dll", CharSet = CharSet.Unicode)] public static extern int CredUIPromptForWindowsCredentials(ref CREDUI_INFO info, int authError, ref uint authPackage, IntPtr inBuffer, uint inSize, out IntPtr outBuffer, out uint outSize, ref bool save, int flags);
  [DllImport("credui.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CredUnPackAuthenticationBuffer(int flags, IntPtr buffer, uint size, StringBuilder user, ref int userLen, StringBuilder domain, ref int domainLen, StringBuilder password, ref int passwordLen);
  [DllImport("ole32.dll")] public static extern void CoTaskMemFree(IntPtr ptr);
  [DllImport("kernel32.dll", EntryPoint = "RtlZeroMemory")] public static extern void ZeroMemory(IntPtr dest, UIntPtr size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int MessageBox(IntPtr hwnd, string text, string caption, uint type);
  [DllImport("kernel32.dll",SetLastError=true)] public static extern IntPtr OpenProcess(uint access,[MarshalAs(UnmanagedType.Bool)] bool inherit,int processId);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] public static extern bool QueryFullProcessImageName(IntPtr process,uint flags,StringBuilder path,ref int size);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct PROCESSENTRY32 { public uint dwSize, cntUsage, th32ProcessID; public UIntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string szExeFile; }
  [DllImport("kernel32.dll",SetLastError=true)] public static extern IntPtr CreateToolhelp32Snapshot(uint flags,uint processId);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] public static extern bool Process32First(IntPtr snapshot,ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] public static extern bool Process32Next(IntPtr snapshot,ref PROCESSENTRY32 entry);
  public enum WTS_CONNECTSTATE_CLASS { WTSActive, WTSConnected, WTSConnectQuery, WTSShadow, WTSDisconnected, WTSIdle, WTSListen, WTSReset, WTSDown, WTSInit }
  [StructLayout(LayoutKind.Sequential)]public struct WTS_SESSION_INFO{public int SessionID;public IntPtr pWinStationName;public WTS_CONNECTSTATE_CLASS State;}
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]public struct STARTUPINFO{public int cb;public string? lpReserved;public string? lpDesktop;public string? lpTitle;public int dwX,dwY,dwXSize,dwYSize,dwXCountChars,dwYCountChars,dwFillAttribute,dwFlags;public short wShowWindow,cbReserved2;public IntPtr lpReserved2,hStdInput,hStdOutput,hStdError;}
  [StructLayout(LayoutKind.Sequential)]public struct PROCESS_INFORMATION{public IntPtr hProcess,hThread;public int dwProcessId,dwThreadId;}
  [DllImport("kernel32.dll")]public static extern uint WTSGetActiveConsoleSessionId(); [DllImport("wtsapi32.dll",SetLastError=true)]public static extern bool WTSQueryUserToken(uint id,out IntPtr token);
  [DllImport("wtsapi32.dll",SetLastError=true)]public static extern bool WTSEnumerateSessions(IntPtr server,int reserved,int version,out IntPtr sessions,out int count); [DllImport("wtsapi32.dll")]public static extern void WTSFreeMemory(IntPtr memory); [DllImport("wtsapi32.dll",SetLastError=true)]public static extern bool WTSQuerySessionInformation(IntPtr server,int sessionId,int infoClass,out IntPtr buffer,out int bytesReturned);
  [DllImport("userenv.dll",SetLastError=true)]public static extern bool CreateEnvironmentBlock(out IntPtr environment,IntPtr token,bool inherit); [DllImport("userenv.dll",SetLastError=true)]public static extern bool DestroyEnvironmentBlock(IntPtr environment);
  [DllImport("advapi32.dll",SetLastError=true,CharSet=CharSet.Unicode)]public static extern bool CreateProcessAsUser(IntPtr token,string app,string command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string? cwd,ref STARTUPINFO si,out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll",SetLastError=true)]public static extern bool CloseHandle(IntPtr h); [DllImport("kernel32.dll",SetLastError=true)]public static extern bool GetNamedPipeClientProcessId(IntPtr pipe,out uint pid);
}

/// Stages, verifies and runs an update installer for the agent, as SYSTEM.
/// The agent passes the path of the installer it downloaded (already checked
/// against the updater signature); this class trusts none of it:
///   1. copies the file into ProgramData\VorionTracker\update (SYSTEM and
///      Administrators only), so it cannot be swapped after the checks;
///   2. requires a valid Authenticode signature (WinVerifyTrust) whose signer
///      is the pinned certificate installed next to this supervisor
///      (VorionPublic.cer, in Program Files);
///   3. refuses an installer older than the installed agent (no downgrades);
///   4. runs it silently with /S /UPDATE, detached, so it keeps running when
///      its own hooks stop this service.
static class UpdateInstaller {
  const long MaxBytes = 300L * 1024 * 1024;
  static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "VorionTracker", "update");

  public static string Stage(string source, string agentPath) {
    if (string.IsNullOrWhiteSpace(source) || !Path.IsPathFullyQualified(source)) throw new ArgumentException("Update installer path is not valid");
    if (!source.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("Update installer must be an .exe file");
    var info = new FileInfo(source);
    if (!info.Exists) throw new FileNotFoundException("Update installer not found", source);
    if (info.Length <= 0 || info.Length > MaxBytes) throw new InvalidDataException("Update installer size is not valid");
    Directory.CreateDirectory(Root); SecretStore.ProtectDirectory(Root);
    foreach (var old in Directory.EnumerateFiles(Root, "*.exe")) { try { File.Delete(old); } catch { } }
    var staged = Path.Combine(Root, $"HourKeeprTrackerSetup-{Guid.NewGuid():N}.exe");
    File.Copy(source, staged, false);
    try { Verify(staged, agentPath); }
    catch { try { File.Delete(staged); } catch { } throw; }
    return staged;
  }

  static void Verify(string file, string agentPath) {
    var trust = Trust.Verify(file);
    if (trust != 0) throw new UnauthorizedAccessException($"Update installer signature is not trusted (0x{trust:X8})");
    var pinnedPath = Path.Combine(Path.GetDirectoryName(Environment.ProcessPath!)!, "VorionPublic.cer");
    if (!File.Exists(pinnedPath)) throw new FileNotFoundException("Pinned signing certificate missing", pinnedPath);
    using var pinned = new System.Security.Cryptography.X509Certificates.X509Certificate2(pinnedPath);
#pragma warning disable SYSLIB0057
    using var signer = new System.Security.Cryptography.X509Certificates.X509Certificate2(System.Security.Cryptography.X509Certificates.X509Certificate.CreateFromSignedFile(file));
#pragma warning restore SYSLIB0057
    if (!string.Equals(signer.Thumbprint, pinned.Thumbprint, StringComparison.OrdinalIgnoreCase)) throw new UnauthorizedAccessException("Update installer is not signed by the HourKeepr certificate");
    var next = VersionOf(file);
    var current = File.Exists(agentPath) ? VersionOf(agentPath) : null;
    if (next is null) throw new InvalidDataException("Update installer has no version");
    if (current is not null && next < current) throw new InvalidOperationException($"Refusing to install {next} over {current}");
  }

  /// Leading "major.minor.patch" of the file's product version.
  static Version? VersionOf(string file) {
    var raw = FileVersionInfo.GetVersionInfo(file).ProductVersion ?? "";
    var digits = new string(raw.TakeWhile(c => char.IsDigit(c) || c == '.').ToArray()).Trim('.');
    return Version.TryParse(digits.Contains('.') ? digits : digits + ".0", out var v) ? new Version(v.Major, v.Minor, Math.Max(v.Build, 0)) : null;
  }

  public static int Launch(string staged) {
    var start = new ProcessStartInfo(staged, "/S /UPDATE") { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Root };
    using var process = Process.Start(start) ?? throw new InvalidOperationException("Update installer did not start");
    return process.Id;
  }

  static class Trust {
    static readonly Guid GenericVerifyV2 = new("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct FileInfoW { public uint cbStruct; [MarshalAs(UnmanagedType.LPWStr)] public string pcwszFilePath; public IntPtr hFile; public IntPtr pgKnownSubject; }
    [StructLayout(LayoutKind.Sequential)]
    struct Data {
      public uint cbStruct; public IntPtr pPolicyCallbackData; public IntPtr pSIPClientData; public uint dwUIChoice; public uint fdwRevocationChecks;
      public uint dwUnionChoice; public IntPtr pFile; public uint dwStateAction; public IntPtr hWVTStateData; public IntPtr pwszURLReference;
      public uint dwProvFlags; public uint dwUIContext; public IntPtr pSignatureSettings;
    }
    [DllImport("wintrust.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    static extern int WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid action, ref Data data);
    const uint WTD_UI_NONE = 2, WTD_REVOKE_NONE = 0, WTD_CHOICE_FILE = 1, WTD_STATEACTION_VERIFY = 1, WTD_STATEACTION_CLOSE = 2, WTD_REVOCATION_CHECK_NONE = 0x10;

    /// 0 = signed and trusted; otherwise the WinVerifyTrust error code.
    public static int Verify(string path) {
      var file = new FileInfoW { cbStruct = (uint)Marshal.SizeOf<FileInfoW>(), pcwszFilePath = path };
      var filePtr = Marshal.AllocHGlobal(Marshal.SizeOf<FileInfoW>());
      try {
        Marshal.StructureToPtr(file, filePtr, false);
        var data = new Data { cbStruct = (uint)Marshal.SizeOf<Data>(), dwUIChoice = WTD_UI_NONE, fdwRevocationChecks = WTD_REVOKE_NONE, dwUnionChoice = WTD_CHOICE_FILE, pFile = filePtr, dwStateAction = WTD_STATEACTION_VERIFY, dwProvFlags = WTD_REVOCATION_CHECK_NONE };
        var result = WinVerifyTrust(new IntPtr(-1), GenericVerifyV2, ref data);
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(new IntPtr(-1), GenericVerifyV2, ref data);
        return result;
      } finally {
        Marshal.DestroyStructure<FileInfoW>(filePtr);
        Marshal.FreeHGlobal(filePtr);
      }
    }
  }
}
