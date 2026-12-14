using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using SteamKit2;
using SteamKit2.Authentication;

if (args is ["--probe"]) return await Connection.Probe();
var verifying = Environment.GetEnvironmentVariable("LXBOT_SERVICE_VERIFY") == "1";
if (verifying && args is ["--test"]) return await StateTests.Run();
using var state = new PrivateState(verifying ? null : PrivateState.Connect());
if (!verifying)
    await state.Restore(Environment.GetEnvironmentVariable("SERVICE_STATE")!,
        Environment.GetEnvironmentVariable("SERVICE_KEY_FILE"));
using var shutdown = new CancellationTokenSource();
using var termination = PosixSignalRegistration.Create(PosixSignal.SIGTERM, signal =>
{
    signal.Cancel = true;
    shutdown.Cancel();
});
using var http = new HttpListener();
http.Prefixes.Add($"http://127.0.0.1:{Environment.GetEnvironmentVariable("PORT")}/");
http.Start();
string? challenge = null;
var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
string status = "signed_out";
var gate = new object();
CancellationTokenSource? session = null;
Task worker = Task.CompletedTask;
Friends? friends = null;
Rpc? rpc = null;

async Task<(string Name, string Token)> Pair(SteamClient client, CancellationToken stop)
{
    using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop);
    deadline.CancelAfter(TimeSpan.FromMinutes(3));
    var qr = await client.Authentication.BeginAuthSessionViaQRAsync(new AuthSessionDetails
    {
        DeviceFriendlyName = "LxBot SteamKit2",
        IsPersistentSession = true
    }).WaitAsync(deadline.Token);
    void Refresh()
    {
        lock (gate) challenge = qr.ChallengeURL;
        ready.TrySetResult();
    }
    try
    {
        qr.ChallengeURLChanged = Refresh;
        Refresh();
        status = "awaiting_scan";
        var result = await qr.PollingWaitForResultAsync(deadline.Token);
        return (result.AccountName, result.RefreshToken);
    }
    finally
    {
        qr.ChallengeURLChanged = null;
        lock (gate) challenge = null;
    }
}

async Task Run(CancellationToken stop)
{
    var attempt = 0;
    var server = 0;
    while (!stop.IsCancellationRequested)
    {
        SteamClient? client = null;
        try
        {
            status = "connecting";
            client = await Connection.Open(Connection.Servers[server], stop);
            var (account, token) = state.Data.Token is { } saved
                ? (state.Data.Binding!.Name, saved)
                : await Pair(client, stop);
            if (state.Data.Binding is { } bound &&
                !string.Equals(bound.Name, account, StringComparison.OrdinalIgnoreCase))
            {
                status = "wrong_account";
                return;
            }
            var user = client.GetHandler<SteamUser>()!;
            var roster = new Friends(client);
            status = "signing_in";
            user.LogOn(new SteamUser.LogOnDetails
            {
                Username = account, AccessToken = token, ShouldRememberPassword = true,
                ChatMode = SteamUser.ChatMode.NewSteamChat
            });
            using var login = CancellationTokenSource.CreateLinkedTokenSource(stop);
            login.CancelAfter(TimeSpan.FromSeconds(30));
            while (true)
            {
                switch (await client.WaitForCallbackAsync(login.Token))
                {
                    case SteamUser.LoggedOnCallback result:
                        if (result.Result != EResult.OK)
                        {
                            if (result.Result is EResult.TryAnotherCM or EResult.ServiceUnavailable or EResult.Busy)
                                throw new IOException();
                            status = $"login_failed_{result.Result}";
                            await state.Save(state.Data with { Token = null });
                            return;
                        }
                        login.CancelAfter(Timeout.InfiniteTimeSpan);
                        if (user.SteamID is not { } id || !await state.Bind(new(account, id.ConvertToUInt64()), token))
                        {
                            status = "wrong_account";
                            return;
                        }
                        client.GetHandler<SteamFriends>()!.SetPersonaState(EPersonaState.Online);
                        lock (gate)
                        {
                            friends = roster;
                            rpc = new Rpc(client.GetHandler<SteamUnifiedMessages>()!);
                            status = "online";
                        }
                        attempt = 0;
                        break;
                    case SteamFriends.FriendsListCallback list:
                        lock (gate) roster.Update(list);
                        break;
                    case SteamFriends.PersonaStateCallback persona:
                        lock (gate) roster.Update(persona);
                        break;
                    case SteamUser.LoggedOffCallback loggedOff when loggedOff.Result is EResult.LoggedInElsewhere or EResult.LogonSessionReplaced:
                        status = "session_replaced";
                        return;
                    case SteamUser.LoggedOffCallback:
                    case SteamClient.DisconnectedCallback:
                        throw new IOException();
                }
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { return; }
        catch (CredentialException)
        {
            status = "credential_unavailable";
            return;
        }
        catch (Exception error)
        {
            if (state.Data.Token == null && (client != null || attempt + 1 >= Connection.Servers.Length))
            {
                status = error switch
                {
                    AuthenticationException failure => $"login_failed_{failure.Result}",
                    OperationCanceledException => "login_timeout",
                    _ when status == "awaiting_scan" => "pairing_ended",
                    _ => "login_unavailable"
                };
                return;
            }
            status = "reconnecting";
        }
        finally
        {
            lock (gate)
            {
                friends = null;
                rpc = null;
            }
            if (client != null)
            {
                if (client.SteamID != null) client.GetHandler<SteamUser>()!.LogOff();
                Connection.Close(client);
            }
        }
        server = (server + 1) % Connection.Servers.Length;
        await Task.Delay(TimeSpan.FromSeconds(Math.Min(60, 1 << Math.Min(6, attempt++))), stop);
    }
}

void Start()
{
    session?.Dispose();
    ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    session = CancellationTokenSource.CreateLinkedTokenSource(shutdown.Token);
    worker = Run(session.Token);
}

async Task<(int, object)> Login()
{
    if (verifying) return (403, new { error = "verification" });
    if (worker.IsCompleted) Start();
    if (state.Data.Token != null) return (409, new { status });
    await Task.WhenAny(ready.Task, worker).WaitAsync(TimeSpan.FromSeconds(35), shutdown.Token);
    string? current;
    lock (gate) current = challenge;
    if (current == null) return (503, new { status });
    using var renderer = Process.Start(new ProcessStartInfo("node", "qr.cjs")
    {
        RedirectStandardInput = true,
        RedirectStandardOutput = true,
        UseShellExecute = false
    })!;
    try
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(shutdown.Token);
        deadline.CancelAfter(TimeSpan.FromSeconds(5));
        await renderer.StandardInput.WriteAsync(current);
        renderer.StandardInput.Close();
        var png = await renderer.StandardOutput.ReadToEndAsync(deadline.Token);
        await renderer.WaitForExitAsync(deadline.Token);
        if (renderer.ExitCode != 0 || png.Length == 0) return (500, new { error = "render_failed" });
        lock (gate)
            if (challenge != current) return (410, new { status });
        return (200, new { png });
    }
    finally
    {
        if (!renderer.HasExited) renderer.Kill();
    }
}

async Task Stop()
{
    session?.Cancel();
    try { await worker; }
    catch (OperationCanceledException) when (session?.IsCancellationRequested == true) { }
    session?.Dispose();
    session = null;
}

async Task<(int, object)> Handle(HttpListenerRequest request)
{
    switch (request.HttpMethod, request.RawUrl)
    {
        case ("GET", "/health"): return (200, new { ok = true });
        case ("POST", "/rpc" or "/rpc/owner"):
        {
            var message = await JsonSerializer.DeserializeAsync<RpcRequest>(request.InputStream, cancellationToken: shutdown.Token);
            Rpc? connection;
            Task<(int, object)> call;
            lock (gate)
            {
                connection = rpc;
                call = Rpc.Dispatch(message, connection, status, request.RawUrl == "/rpc/owner");
            }
            var result = await call.WaitAsync(TimeSpan.FromSeconds(10), shutdown.Token);
            lock (gate)
            {
                if (connection != rpc && message?.action == "call") return (503, new { error = "session_changed" });
                return result;
            }
        }
        case ("GET", "/status"):
            lock (gate)
            {
                return (200, new { steamId = state.Data.Binding?.SteamId.ToString(), status });
            }
        case ("GET", "/friends" or "/friend-requests"):
            lock (gate)
            {
                if (friends == null) return (409, new { error = "not_online", status });
                return friends.List(request.RawUrl == "/friends"
                    ? EFriendRelationship.Friend : EFriendRelationship.RequestRecipient);
            }
        case ("POST", "/player" or "/friend-requests/accept" or "/friend-requests/decline" or "/friend-requests/accept-next"):
            var automatic = request.RawUrl == "/friend-requests/accept-next";
            var input = await JsonSerializer.DeserializeAsync<PlayerQuery>(request.InputStream, cancellationToken: shutdown.Token);
            if (automatic && input is not { steamId: null }) return (400, new { error = "unexpected_target" });
            ulong id;
            if (automatic) id = 0;
            else if (input?.Id() is { } target) id = target;
            else return (400, new { error = "invalid_steam_id" });
            Friends current;
            Task<(int, object)> operation;
            lock (gate)
            {
                if (friends == null) return (409, new { error = "not_online", status });
                current = friends;
                if (automatic)
                {
                    if (!current.Synchronized) return (409, new { error = "friends_syncing" });
                    if (current.NextRequest() is not { } next) return (200, new { accepted = false });
                    id = next;
                }
                operation = request.RawUrl == "/player" ? current.Player(id)
                    : current.Respond(id, automatic || request.RawUrl == "/friend-requests/accept");
            }
            var response = await operation.WaitAsync(TimeSpan.FromSeconds(10), shutdown.Token);
            lock (gate)
            {
                if (friends != current) return (503, new { error = "session_changed" });
                if (request.RawUrl != "/player" && response.Item1 == 200) current.RemoveHandledRequest(id);
                if (automatic && response.Item1 == 200) return (200, new { accepted = true });
                return response;
            }
        case ("POST", "/login"):
            return await Login();
        case ("POST", "/logout"):
            await Stop();
            await state.Save(new(null, null));
            status = "signed_out";
            return (200, new { status });
        default: return (404, new { error = "unknown_operation" });
    }
}

if (!verifying && state.Data.Token != null) Start();
try
{
    while (!shutdown.IsCancellationRequested)
    {
        var context = await http.GetContextAsync().WaitAsync(shutdown.Token);
        using var response = context.Response;
        (int code, object body) result;
        try { result = await Handle(context.Request); }
        catch (JsonException) { result = (400, new { error = "invalid_json" }); }
        catch (Exception) { result = (503, new { error = "operation_incomplete" }); }
        try
        {
            response.StatusCode = result.code;
            response.ContentType = "application/json";
            await JsonSerializer.SerializeAsync(response.OutputStream, result.body, cancellationToken: shutdown.Token);
        }
        catch (HttpListenerException) { Console.Error.WriteLine("Caller disconnected before the response."); }
    }
}
catch (OperationCanceledException) when (shutdown.IsCancellationRequested) { return 0; }
finally { await Stop(); }
return 0;

