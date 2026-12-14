using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading.Tasks;
using SteamKit2;
using SteamKit2.Internal;
using Details = SteamKit2.Internal.CPlayer_GetPlayerLinkDetails_Response.PlayerLinkDetails;

static class StateTests
{
    public static async Task<int> Run()
    {
        var request = (CPlayer_GetOwnedGames_Request)Rpc.Decode(typeof(CPlayer_GetOwnedGames_Request),
            JsonSerializer.SerializeToElement(new { steamid = "76561197960265851", appids_filter = new[] { 730, 440 }, include_appinfo = true }));
        if (request.steamid != 76561197960265851 || request.appids_filter.Count != 2 ||
            request.appids_filter[1] != 440 || !request.include_appinfo) throw new Exception("RPC request conversion failed");
        await TestRpc();
        await TestFriends();
        var directory = Directory.CreateTempSubdirectory();
        var key = RandomNumberGenerator.GetBytes(32);
        var owner = new Identity("synthetic", 76561197960265851);
        var legacy = JsonSerializer.SerializeToUtf8Bytes(new {
            Binding = owner, Token = "test-only", Mailboxes = new { pending = 1 }
        });
        var format = "steam-client/account/v2"u8.ToArray();
        var file = new byte[format.Length + 28 + legacy.Length];
        format.CopyTo(file, 0);
        RandomNumberGenerator.Fill(file.AsSpan(format.Length, 12));
        using var cipher = new AesGcm(key, 16);
        cipher.Encrypt(file.AsSpan(format.Length, 12), legacy, file.AsSpan(format.Length + 28),
            file.AsSpan(format.Length + 12, 16), format);
        try
        {
            var path = Path.Combine(directory.FullName, "account.bin");
            var keyPath = Path.Combine(directory.FullName, "test-key");
            File.WriteAllBytes(keyPath, key);
            File.WriteAllBytes(path, file);
            using var first = new PrivateState(PrivateState.Connect());
            await first.Restore(directory.FullName, keyPath);
            if (File.Exists(path) || first.Data != new Account(owner, "test-only")) throw new Exception("Migration failed");
            var archive = File.ReadAllBytes(Path.Combine(directory.FullName, "mailboxes.bin"));
            var plain = new byte[archive.Length - format.Length - 28];
            cipher.Decrypt(archive.AsSpan(format.Length, 12), archive.AsSpan(format.Length + 28),
                archive.AsSpan(format.Length + 12, 16), plain, format);
            using var json = JsonDocument.Parse(plain);
            if (json.RootElement.GetProperty("Token").ValueKind != JsonValueKind.Null ||
                json.RootElement.GetProperty("Mailboxes").GetProperty("pending").GetInt32() != 1)
                throw new Exception("Archive failed");
            using var stale = new PrivateState(PrivateState.Connect());
            await stale.Restore(directory.FullName, null);
            if (stale.Data != first.Data || !await first.Bind(owner, "updated")) throw new Exception("Restore failed");
            try
            {
                await stale.Bind(owner, "stale");
                throw new Exception("Stale write accepted");
            }
            catch (CredentialException) { }
            if (stale.Data.Token != "updated" || await first.Bind(new("other", 123), "other"))
                throw new Exception("Binding changed unexpectedly");
            await first.Save(new(null, null));
            using var last = new PrivateState(PrivateState.Connect());
            await last.Restore(directory.FullName, null);
            if (last.Data != new Account(null, null)) throw new Exception("Logout failed");
            return 0;
        }
        finally { directory.Delete(true); }
    }

    static async Task TestRpc()
    {
        var client = new SteamClient();
        var rpc = new Rpc(client.GetHandler<SteamUnifiedMessages>()!);
        var (_, catalog) = await Rpc.Dispatch(new("list", null, default, null), null, "signed_out");
        var methods = (string[])catalog;
        foreach (var method in methods)
        {
            var (_, descriptor) = await Rpc.Dispatch(new("describe", method, default, null), null, "signed_out");
            var info = JsonSerializer.SerializeToElement(descriptor);
            var parameters = method is "Player.AddFriend" or "Player.RemoveFriend"
                ? JsonSerializer.SerializeToElement(new { steamid = "76561197960265851" }) : default;
            try
            {
                var (code, result) = await Rpc.Dispatch(new("call", method, parameters, null), rpc, "signed_out");
                if (!info.GetProperty("notification").GetBoolean() || code != 200 ||
                    !JsonSerializer.SerializeToElement(result).GetProperty("dispatched").GetBoolean())
                    throw new Exception($"Unexpected disconnected SDK response for {method}");
            }
            catch (AsyncJobFailedException) { }
            catch (Exception error) { throw new Exception(method, error); }
        }
        const string presence = """
            "RichPresence" {
                "steam_display" "#Playing"
                "steam_player_group_size" "2"
                "Steam_Player_Group" "team"
                "connect" "invite"
                "CONNECT" "duplicate"
                "nested" { "connect" "nested-invite" }
            }
            """;
        var details = new CPlayer_GetPlayerLinkDetails_Response();
        foreach (var hidden in new[] { false, true })
            details.accounts.Add(new Details { private_data = new() {
                account_name = "hidden", game_device_name = "hidden", game_server_port = 1234,
                game_is_private = hidden, game_id = 42, rich_presence_kv = presence
            } });
        var (_, payload) = await Rpc.Complete(Task.FromResult(new { Result = EResult.OK, Body = details }));
        var accounts = ((JsonElement)payload).GetProperty("accounts");
        var visible = accounts[0].GetProperty("private_data");
        var confidential = accounts[1].GetProperty("private_data");
        var filtered = KeyValue.LoadFromString(visible.GetProperty("rich_presence_kv").GetString()!);
        if (filtered?.Children.Count != 2 || filtered["steam_display"].Value != "#Playing" ||
            filtered["steam_player_group_size"].Value != "2" ||
            RichPresenceHandler.FilterVdf("malformed") != "" ||
            visible.TryGetProperty("lobby_steam_id", out _) || visible.TryGetProperty("game_server_steam_id", out _) ||
            visible.GetProperty("game_id").GetString() != "42" || visible.TryGetProperty("account_name", out _) ||
            visible.TryGetProperty("game_server_ip_address", out _) || visible.TryGetProperty("game_server_port", out _) ||
            visible.TryGetProperty("game_device_name", out _) || confidential.TryGetProperty("rich_presence_kv", out _) ||
            confidential.TryGetProperty("game_id", out _)) throw new Exception("Unexpected player details");
        var favorites = (SteamKit2.WebUI.Internal.CFriendsList_SetFavorites_Request)Rpc.Decode(
            typeof(SteamKit2.WebUI.Internal.CFriendsList_SetFavorites_Request),
            JsonSerializer.SerializeToElement(new { favorites = new[] { new { accountid = 123 } } }));
        if (favorites.favorites.Single().accountid != 123) throw new Exception("Nested write lost its target");
        foreach (var result in new[] { EResult.OK, EResult.AccessDenied })
        {
            var packet = new ClientMsgProtobuf<CPlayer_GetOwnedGames_Response>(EMsg.ServiceMethodResponse);
            packet.TargetJobID = client.GetNextJobID();
            packet.ProtoHeader.eresult = (int)result;
            packet.Body.games.Add(new() { appid = 730, name = "Example" });
            var reply = (SteamUnifiedMessages.ServiceMethodResponse<CPlayer_GetOwnedGames_Response>)Activator.CreateInstance(
                typeof(SteamUnifiedMessages.ServiceMethodResponse<CPlayer_GetOwnedGames_Response>),
                BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public, null,
                new object[] { new PacketClientMsgProtobuf(packet.MsgType, packet.Serialize()) }, null)!;
            var (code, body) = await Rpc.Complete(Task.FromResult(reply));
            if (result == EResult.OK)
            {
                if (code != 200 || ((JsonElement)body).GetProperty("games")[0].GetProperty("appid").GetUInt32() != 730)
                    throw new Exception("Missing SDK response");
            }
            else if (code != 502 || JsonSerializer.SerializeToElement(body).GetProperty("error").GetString() != "AccessDenied")
                throw new Exception("Missing SDK error");
        }
    }

    static async Task TestFriends()
    {
        const ulong friend = 76561197960265851;
        const ulong pending = friend + 1;
        var client = new SteamClient();
        var roster = new Friends(client);
        void Receive(EMsg type, byte[] packet)
        {
            client.GetHandler<SteamFriends>()!.HandleMsg(new PacketClientMsgProtobuf(type, packet));
            switch (client.GetCallback())
            {
                case SteamFriends.FriendsListCallback list: roster.Update(list); break;
                case SteamFriends.PersonaStateCallback persona: roster.Update(persona); break;
                default: throw new Exception("Missing Steam callback");
            }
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
            data.friendid = friend;
            packet.Body.friends.Add(data);
            Receive(packet.MsgType, packet.Serialize());
        }
        if (roster.List(EFriendRelationship.Friend).Item1 != 409) throw new Exception("Unsynced roster");
        List(false, (friend, EFriendRelationship.Friend), (pending, EFriendRelationship.RequestRecipient),
            (friend + 2, EFriendRelationship.RequestInitiator), (friend + 3, EFriendRelationship.Blocked));
        var rpc = new Rpc(client.GetHandler<SteamUnifiedMessages>()!);
        foreach (var (method, target) in new[] { ("Player.AddFriend", pending), ("Player.RemoveFriend", pending),
            ("Player.RemoveFriend", friend), ("Player.AddFriend", friend + 4), ("Player.RemoveFriend", friend + 2) })
        {
            var parameters = JsonSerializer.SerializeToElement(new { steamid = target.ToString() });
            try
            {
                await Rpc.Dispatch(new("call", method, parameters, null), rpc, "online");
                throw new Exception($"Expected SDK dispatch for {method}");
            }
            catch (AsyncJobFailedException) { }
        }
        if (roster.List(EFriendRelationship.RequestRecipient).Item2 is not Profile[] requests ||
            requests.Length != 1 || requests[0].steamId != pending.ToString()) throw new Exception("Wrong invitations");
        Persona(EClientPersonaStateFlag.PlayerName, new() { player_name = "Example" });
        Persona(EClientPersonaStateFlag.Presence | EClientPersonaStateFlag.GameExtraInfo,
            new() { persona_state = (uint)EPersonaState.Online, gameid = 42, game_played_app_id = 42, game_name = "Test" });
        var snapshot = (Profile[])roster.List(EFriendRelationship.Friend).Item2;
        if (snapshot is not [{ name: "Example", presence: "Online", game: { appId: 42, name: "Test" } }])
            throw new Exception("Missing presence");
        Persona(EClientPersonaStateFlag.GameExtraInfo, new());
        if ((await roster.Player(friend)).Item2 is not Profile { presence: "Online", game: null })
            throw new Exception("Stale game");
        if (Friends.Accepted(pending, new() { friend_relationship = (uint)EFriendRelationship.Friend }).Item1 != 200 ||
            Friends.Accepted(pending, new() { invite_sent = true }).Item1 != 409 ||
            Friends.Accepted(pending, new() { result = (int)EResult.AccessDenied }).Item1 != 502 ||
            Friends.Declined(pending, new() { friend_relationship = (uint)EFriendRelationship.None }).Item1 != 200 ||
            Friends.Declined(pending, new()).Item1 != 409) throw new Exception("Incorrect response confirmation");
        if (roster.NextRequest() != pending) throw new Exception("Wrong auto-accept target");
        var change = new TaskCompletionSource<EFriendRelationship>(TaskCreationOptions.RunContinuationsAsynchronously);
        var confirmation = Friends.Confirm(pending, true, Friends.Accepted(pending, new()), change.Task);
        change.SetResult(EFriendRelationship.Friend);
        if ((await confirmation).Item1 != 200 ||
            (await Friends.Confirm(pending, false, Friends.Declined(pending, new()), change.Task)).Item1 != 409 ||
            (await Friends.Confirm(pending, true, Friends.Accepted(pending, new() { result = (int)EResult.Fail }), change.Task)).Item1 != 502)
            throw new Exception("Unconfirmed reply did not match the relationship update");
        roster.RemoveHandledRequest(pending);
        if (roster.NextRequest() != null) throw new Exception("Unexpected auto-accept target");
        if ((await roster.Respond(pending, false)).Item1 != 409) throw new Exception("Repeated decision");
        List(true, (pending, EFriendRelationship.None));
        foreach (var id in new[] { friend, pending, friend + 2, friend + 3 })
            foreach (var accept in new[] { true, false })
                if ((await roster.Respond(id, accept)).Item1 != 409) throw new Exception("Invalid invitation");
        List(false, (pending, EFriendRelationship.RequestRecipient), (pending + 1, EFriendRelationship.RequestRecipient));
        if (roster.NextRequest() != pending + 1 || roster.NextRequest() != pending)
            throw new Exception("One failing request starved another");
        List(false);
        if (((Profile[])roster.List(EFriendRelationship.Friend).Item2).Length != 0)
            throw new Exception("Stale friends");
        var details = new Details {
            public_data = new() { steamid = friend, persona_name = "Example" },
            private_data = new() { account_name = "hidden", game_id = 42, game_extra_info = "hidden", game_is_private = true }
        };
        if (Profile.From(details) != new Profile(friend.ToString(), "Example"))
            throw new Exception("Private data exposed");
    }
}
