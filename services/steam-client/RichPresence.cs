using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.IO;
using System.Linq;
using System.Text;
using SteamKit2;
using SteamKit2.Internal;
using Persona = SteamKit2.Internal.CMsgClientPersonaState.Friend;

// SteamKit2 3.5.0 does not expose the KV list in PersonaStateCallback.
// Handle the wire messages in order on the receive thread. The HTTP side
// reads immutable snapshots and joins only on the same friend and game.
sealed class RichPresenceHandler : ClientMsgHandler
{
    readonly ConcurrentDictionary<string, Profile> snapshots = new();

    static bool Visible(string? key) => !string.IsNullOrWhiteSpace(key) &&
        !key.Trim().Equals("connect", StringComparison.OrdinalIgnoreCase) &&
        !key.Trim().Equals("steam_player_group", StringComparison.OrdinalIgnoreCase);

    public static string FilterVdf(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return "";
        var presence = KeyValue.LoadFromString(text);
        if (presence == null || !string.Equals(presence.Name, "RichPresence", StringComparison.OrdinalIgnoreCase))
            return "";
        presence.Children.RemoveAll(item => !Visible(item.Name) || item.Children.Count != 0);
        if (presence.Children.Count == 0) return "";
        using var output = new MemoryStream();
        presence.SaveToStream(output, false);
        return Encoding.UTF8.GetString(output.ToArray());
    }

    public Profile Include(Profile profile)
    {
        if (profile.game is not { } game || profile.presence is nameof(EPersonaState.Offline) or nameof(EPersonaState.Invisible) ||
            !snapshots.TryGetValue(profile.steamId, out var current) || current.richPresence == null ||
            current.game?.gameId != game.gameId || current.game.appId != game.appId) return profile;
        return profile with { richPresence = current.richPresence };
    }

    public override void HandleMsg(IPacketMsg packet)
    {
        if (!packet.IsProto) return;
        if (packet.MsgType == EMsg.ClientFriendsList)
        {
            var list = new ClientMsgProtobuf<CMsgClientFriendsList>(packet).Body;
            if (!list.bincremental) snapshots.Clear();
            foreach (var entry in list.friends)
            {
                var id = entry.ulfriendid.ToString();
                if (entry.efriendrelationship == (uint)EFriendRelationship.Friend && new SteamID(entry.ulfriendid).IsIndividualAccount)
                    snapshots.TryAdd(id, new Profile(id));
                else snapshots.TryRemove(id, out _);
            }
            return;
        }
        if (packet.MsgType != EMsg.ClientPersonaState) return;
        var body = new ClientMsgProtobuf<CMsgClientPersonaState>(packet).Body;
        var flags = (EClientPersonaStateFlag)body.status_flags;
        foreach (var data in body.friends)
        {
            var id = data.friendid.ToString();
            if (snapshots.TryGetValue(id, out var profile)) snapshots[id] = Merge(profile, data, flags);
        }
    }

    static Profile Merge(Profile profile, Persona data, EClientPersonaStateFlag flags)
    {
        if (flags.HasFlag(EClientPersonaStateFlag.Presence))
            profile = profile with { presence = ((EPersonaState)data.persona_state).ToString() };
        if (profile.presence is nameof(EPersonaState.Offline) or nameof(EPersonaState.Invisible))
            return profile with { game = null, richPresence = null };
        if (flags.HasFlag(EClientPersonaStateFlag.GameExtraInfo))
        {
            var next = Game.From(data.gameid, data.game_played_app_id, null);
            if (next != profile.game) profile = profile with { game = next, richPresence = null };
        }
        if (profile.game is not { } game || (!flags.HasFlag(EClientPersonaStateFlag.RichPresence) &&
            data.rich_presence.Count == 0 && data.other_game_data.Count == 0)) return profile;
        var pairs = data.rich_presence;
        // RP-only deltas may omit the primary game id. If only secondary
        // games are supplied, use only a matching CGameID.
        var otherOnly = data.gameid == 0 && data.game_played_app_id == 0 &&
            pairs.Count == 0 && data.other_game_data.Count != 0;
        if (otherOnly || (data.gameid != 0 && data.gameid.ToString() != game.gameId) ||
            (data.game_played_app_id != 0 && data.game_played_app_id != game.appId))
        {
            var other = data.other_game_data.FirstOrDefault(item => item.gameid.ToString() == game.gameId);
            if (other == null) return profile; // Late update for a different game.
            pairs = other.rich_presence;
        }

        var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var pair in pairs)
        {
            if (!Visible(pair.key)) continue;
            if (pair.value.Length == 0) values.Remove(pair.key);
            else values[pair.key] = pair.value;
        }
        return profile with { richPresence = values.Count == 0 ? null : values };
    }
}
