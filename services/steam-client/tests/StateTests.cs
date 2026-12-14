using System;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using SteamKit2;
using SteamKit2.Internal;

static class StateTests
{
    // Only attached to a disconnected test client. Inspect the serialized
    // synthetic friend request, without logging or retaining packet bytes.
    sealed class FriendRequests : IDebugNetworkListener
    {
        public int Count { get; private set; }
        public EClientPersonaStateFlag Flags { get; private set; }
        public ulong[] Targets { get; private set; } = Array.Empty<ulong>();
        public void OnIncomingNetworkMessage(EMsg type, byte[] data) { }
        public void OnOutgoingNetworkMessage(EMsg type, byte[] data)
        {
            if (type != EMsg.ClientRequestFriendData) return;
            var packet = new PacketClientMsgProtobuf(type, data);
            var request = new ClientMsgProtobuf<CMsgClientRequestFriendData>(packet).Body;
            Flags = (EClientPersonaStateFlag)request.persona_state_requested;
            Targets = request.friends.ToArray();
            Count++;
        }
    }

    public static async Task Main()
    {
        const ulong friend = 76561197960265851;
        const ulong pending = friend + 1;
        var client = Connection.CreateClient();
        var expected = new SteamClient().Configuration.DefaultPersonaStateFlags | EClientPersonaStateFlag.RichPresence;
        if (client.Configuration.DefaultPersonaStateFlags != expected) throw new Exception("Missing login flags");
        var sent = new FriendRequests();
        client.DebugNetworkListener = sent;
        var roster = new Friends(client);
        void Receive(EMsg type, byte[] packet)
        {
            var message = new PacketClientMsgProtobuf(type, packet);
            client.GetHandler<SteamFriends>()!.HandleMsg(message);
            client.GetHandler<RichPresenceHandler>()!.HandleMsg(message);
            var received = false;
            while (client.GetCallback() is { } callback)
            {
                received = true;
                switch (callback)
                {
                    case SteamFriends.FriendsListCallback list: roster.Update(list); break;
                    case SteamFriends.PersonaStateCallback persona: roster.Update(persona); break;
                    default: throw new Exception("Unexpected Steam callback");
                }
            }
            if (!received) throw new Exception("Missing Steam callback");
        }
        void List(bool incremental, params (ulong Id, EFriendRelationship Relation)[] entries)
        {
            var packet = new ClientMsgProtobuf<CMsgClientFriendsList>(EMsg.ClientFriendsList);
            packet.Body.bincremental = incremental;
            foreach (var entry in entries)
                packet.Body.friends.Add(new() { ulfriendid = entry.Id, efriendrelationship = (uint)entry.Relation });
            Receive(packet.MsgType, packet.Serialize());
        }
        void Persona(EClientPersonaStateFlag flags, CMsgClientPersonaState.Friend data)
        {
            var packet = new ClientMsgProtobuf<CMsgClientPersonaState>(EMsg.ClientPersonaState);
            packet.Body.status_flags = (uint)flags;
            if (data.friendid == 0) data.friendid = friend;
            packet.Body.friends.Add(data);
            Receive(packet.MsgType, packet.Serialize());
        }
        if (roster.List(EFriendRelationship.Friend).Item1 != 409) throw new Exception("Unsynced roster");
        List(false, (friend, EFriendRelationship.Friend), (pending, EFriendRelationship.RequestRecipient),
            (friend + 2, EFriendRelationship.RequestInitiator), (friend + 3, EFriendRelationship.Blocked));
        if (sent.Count != 1 || sent.Flags != expected || !sent.Targets.Contains(friend))
            throw new Exception("Initial friend request missing Rich Presence");
        if (roster.List(EFriendRelationship.RequestRecipient).Item2 is not Profile[] requests ||
            requests.Length != 1 || requests[0].steamId != pending.ToString()) throw new Exception("Wrong invitations");
        Persona(EClientPersonaStateFlag.PlayerName, new() { player_name = "Example" });
        Persona(EClientPersonaStateFlag.Presence | EClientPersonaStateFlag.GameExtraInfo,
            new() { persona_state = (uint)EPersonaState.Online, gameid = 42, game_played_app_id = 42, game_name = "Test" });
        var snapshot = (Profile[])roster.List(EFriendRelationship.Friend).Item2;
        if (snapshot is not [{ name: "Example", presence: "Online", game: { appId: 42, name: "Test" } }])
            throw new Exception("Missing presence");
        Profile Current() => ((Profile[])roster.List(EFriendRelationship.Friend).Item2).Single();
        const EClientPersonaStateFlag rich = EClientPersonaStateFlag.RichPresence;
        if (sent.Count != 2 || sent.Flags != rich || sent.Targets is not [friend])
            throw new Exception("Missing targeted presence refresh");
        if (JsonSerializer.SerializeToElement(Current()).GetProperty("richPresence").ValueKind != JsonValueKind.Null)
            throw new Exception("Expected explicit null for no Rich Presence");
        Persona(rich, new() { gameid = 42, rich_presence = {
            new() { key = "status", value = "First" }, new() { key = "status", value = "Playing" },
            new() { key = "steam_display", value = "#Playing" }, new() { key = "Steam_Player_Group", value = "team" },
            new() { key = "steam_player_group_size", value = "2" }, new() { key = "map", value = "Hub" },
            new() { key = "Connect", value = "join code" }, new() { key = "", value = "invalid" }
        } });
        var playing = Current();
        var json = JsonSerializer.SerializeToElement(playing);
        if (playing.richPresence is not { Count: 4 } kv || kv["status"] != "Playing" || kv["map"] != "Hub" ||
            kv.ContainsKey("steam_player_group") || kv["steam_player_group_size"] != "2" ||
            json.GetProperty("richPresence").GetProperty("steam_display").GetString() != "#Playing" ||
            (playing with { richPresence = null }) != snapshot[0] || !Equals((await roster.Player(friend)).Item2, playing))
            throw new Exception("Rich Presence snapshot or player mismatch");
        Persona(EClientPersonaStateFlag.PlayerName, new() { player_name = "Example" });
        Persona(rich, new() { gameid = 99, rich_presence = { new() { key = "status", value = "Late" } } });
        Persona(rich, new() { other_game_data = { new() { gameid = 99 } } });
        if (Current() != playing || sent.Count != 2) throw new Exception("Cross-game update or request loop");
        Persona(rich, new() { gameid = 99, other_game_data = {
            new() { gameid = 42, rich_presence = { new() { key = "status", value = "Correct game" } } } } });
        if (Current().richPresence is not { Count: 1 } other || other["status"] != "Correct game" || kv["status"] != "Playing")
            throw new Exception("Incorrect app association or mutable snapshot");
        Persona(rich, new());
        if (Current().richPresence != null) throw new Exception("Stale KV after explicit clear");
        Persona(rich, new() { rich_presence = { new() { key = "status", value = "Playing" } } });
        if (Current().richPresence?["status"] != "Playing") throw new Exception("Missing delta");
        Persona(EClientPersonaStateFlag.GameExtraInfo, new() { gameid = 43 });
        if (Current().richPresence != null) throw new Exception("Stale KV after switch");
        Persona(rich | EClientPersonaStateFlag.GameExtraInfo, new() { gameid = 44,
            rich_presence = { new() { key = "status", value = "Second" } } });
        if (Current().richPresence?["status"] != "Second") throw new Exception("Combined update missing");
        Persona(EClientPersonaStateFlag.Presence, new() { persona_state = (uint)EPersonaState.Offline });
        Persona(rich, new() { rich_presence = { new() { key = "status", value = "Late" } } });
        if (Current() is not { game: null, richPresence: null }) throw new Exception("Stale offline presence");
        Persona(EClientPersonaStateFlag.Presence | EClientPersonaStateFlag.GameExtraInfo | rich,
            new() { friendid = pending, persona_state = (uint)EPersonaState.Online, gameid = 42,
                rich_presence = { new() { key = "status", value = "Private" } } });
        if (((Profile[])roster.List(EFriendRelationship.RequestRecipient).Item2).Single().richPresence != null)
            throw new Exception("Non-friend Rich Presence exposed");
        Persona(EClientPersonaStateFlag.Presence | EClientPersonaStateFlag.GameExtraInfo | rich,
            new() { persona_state = (uint)EPersonaState.Online, gameid = 42,
                rich_presence = { new() { key = "status", value = "Back" } } });
        Persona(EClientPersonaStateFlag.GameExtraInfo, new());
        if ((await roster.Player(friend)).Item2 is not Profile { presence: "Online", game: null, richPresence: null })
            throw new Exception("Stale game");
        Persona(EClientPersonaStateFlag.GameExtraInfo | rich, new() { gameid = 42,
            rich_presence = { new() { key = "status", value = "Replaying" } } });
        if (Current().richPresence?["status"] != "Replaying") throw new Exception("Missing restart");
        List(true, (friend, EFriendRelationship.None));
        if (client.GetHandler<RichPresenceHandler>()!.Include(snapshot[0]).richPresence != null)
            throw new Exception("Stale removed friend");
        List(true, (pending, EFriendRelationship.Friend));
        if (sent.Flags != expected || sent.Targets is not [pending]) throw new Exception("Incremental request missing RP");
        var method = "Community.GetAppRichPresenceLocalization";
        var (code, info) = await Rpc.Dispatch(new("describe", method, default, null), null, "signed_out");
        var schema = JsonSerializer.SerializeToElement(info);
        var parameters = schema.GetProperty("parameters");
        if (code != 200 || schema.GetProperty("method").GetString() != method || schema.GetProperty("notification").GetBoolean() ||
            parameters.GetProperty("appid").GetString() != "Int32" || parameters.GetProperty("language").GetString() != "string")
            throw new Exception("Unexpected localization schema");
        var args = JsonSerializer.SerializeToElement(new { appid = 5105090, language = "schinese" });
        if ((await Rpc.Dispatch(new("call", method, args, null), null, "signed_out")).Item1 != 409)
            throw new Exception("Expected offline localization call");
    }
}
