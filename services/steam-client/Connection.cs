using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using SteamKit2;
using SteamKit2.Discovery;

static class Connection
{
    // SteamFriends uses these flags for the initial roster and RequestFriendInfo.
    static readonly EClientPersonaStateFlag PersonaFlags =
        SteamConfiguration.Create(_ => { }).DefaultPersonaStateFlags | EClientPersonaStateFlag.RichPresence;

    static SteamConfiguration Config() => SteamConfiguration.Create(builder => builder
        .WithDefaultPersonaStateFlags(PersonaFlags)
        .WithProtocolTypes(ProtocolTypes.WebSocket)
        .WithDirectoryFetch(false)
        .WithConnectionTimeout(TimeSpan.FromSeconds(8)));

    public static readonly ServerRecord[] Servers = JsonDocument.Parse(File.ReadAllBytes("service.json"))
        .RootElement.GetProperty("egress").EnumerateArray()
        .Select(entry => ServerRecord.CreateWebSocketServer($"{entry.GetProperty("host")}:{entry.GetProperty("port")}"))
        .ToArray();

    internal static SteamClient CreateClient()
    {
        var client = new SteamClient(Config());
        client.AddHandler(new RichPresenceHandler());
        return client;
    }

    public static async Task<SteamClient> Open(ServerRecord server, CancellationToken stop)
    {
        var client = CreateClient();
        try
        {
            client.Connect(server);
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop);
            deadline.CancelAfter(TimeSpan.FromSeconds(12));
            while (true)
            {
                switch (await client.WaitForCallbackAsync(deadline.Token))
                {
                    case SteamClient.ConnectedCallback: return client;
                    case SteamClient.DisconnectedCallback: throw new IOException("Disconnected");
                }
            }
        }
        catch
        {
            Close(client);
            throw;
        }
    }

    public static void Close(SteamClient client)
    {
        try { client.Disconnect(); }
        catch (InvalidOperationException error)
        {
            if (error.StackTrace?.Contains("SteamKit2.WebSocketConnection.WebSocketContext.Dispose()") != true)
                throw;
            Console.Error.WriteLine("SteamKit2 3.5.0 WebSocket close raced cancellation. Discarding client.");
        }
    }

    public static async Task<int> Probe()
    {
        var results = await Task.WhenAll(Servers.Select(async server =>
        {
            try
            {
                var client = await Open(server, CancellationToken.None);
                Close(client);
                Console.WriteLine($"{server.EndPoint}: connected");
                return true;
            }
            catch (Exception error)
            {
                Console.WriteLine($"{server.EndPoint}: {error}");
                return false;
            }
        }));
        return results.Any(connected => connected) ? 0 : 1;
    }
}
