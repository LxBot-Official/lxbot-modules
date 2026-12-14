using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using SteamKit2;
using SteamKit2.Internal;
using Details = SteamKit2.Internal.CPlayer_GetPlayerLinkDetails_Response.PlayerLinkDetails;

sealed record PlayerQuery(string? steamId)
{
    public ulong? Id()
    {
        if (!ulong.TryParse(steamId, out var value) || value.ToString() != steamId) return null;
        var id = new SteamID(value);
        return id.IsValid && id.IsIndividualAccount && id.AccountUniverse == EUniverse.Public &&
            id.AccountInstance == SteamID.DesktopInstance ? value : null;
    }
}

sealed record Game(string gameId, uint appId, string? name)
{
    public static Game? From(ulong id, uint app, string? name) =>
        id == 0 && app == 0 ? null : new((id == 0 ? app : id).ToString(),
            app == 0 ? new GameID(id).AppID : app, string.IsNullOrEmpty(name) ? null : name);
}

sealed record Profile(string steamId, string? name = null, string? avatarHash = null,
    string? presence = null, Game? game = null, IReadOnlyDictionary<string, string>? richPresence = null)
{
    static string? Avatar(byte[]? hash) => hash is { Length: 20 } && hash.Any(value => value != 0)
        ? Convert.ToHexStringLower(hash) : null;

    public static Profile From(Details data)
    {
        var info = data.public_data;
        var state = data.private_data;
        return new(info.steamid.ToString(), info.ShouldSerializepersona_name() ? info.persona_name : null,
            Avatar(info.sha_digest_avatar),
            state?.ShouldSerializepersona_state() == true ? ((EPersonaState)state.persona_state).ToString() : null,
            state == null || state.game_is_private ? null : Game.From(state.game_id, 0, state.game_extra_info));
    }

    public Profile Update(SteamFriends.PersonaStateCallback update)
    {
        var flags = update.StatusFlags;
        var next = this;
        if (flags.HasFlag(EClientPersonaStateFlag.PlayerName)) next = next with { name = update.Name };
        if (flags.HasFlag(EClientPersonaStateFlag.Presence))
            next = next with { presence = update.State.ToString(), avatarHash = Avatar(update.AvatarHash) };
        if (flags.HasFlag(EClientPersonaStateFlag.GameExtraInfo))
            next = next with { game = Game.From(update.GameID, update.GameAppID, update.GameName) };
        if (next.presence == nameof(EPersonaState.Offline)) next = next with { game = null };
        return next;
    }
}

sealed class Friends
{
    readonly SteamFriends friends;
    readonly RichPresenceHandler? rich;
    readonly Player player;
    readonly Dictionary<ulong, (EFriendRelationship Relation, Profile Profile)> people = new();
    bool synchronized;
    ulong lastAttempt;
    sealed record Decision(ulong Id, TaskCompletionSource<EFriendRelationship> Change);
    Decision? pendingDecision;

    public Friends(SteamClient client)
    {
        friends = client.GetHandler<SteamFriends>()!;
        rich = client.GetHandler<RichPresenceHandler>();
        player = client.GetHandler<SteamUnifiedMessages>()!.CreateService<Player>();
    }

    public void Update(SteamFriends.FriendsListCallback list)
    {
        if (!list.Incremental)
        {
            people.Clear();
            synchronized = true;
        }
        foreach (var friend in list.FriendList)
        {
            if (!friend.SteamID.IsIndividualAccount) continue;
            var id = friend.SteamID.ConvertToUInt64();
            if (pendingDecision is { } decision && decision.Id == id &&
                friend.Relationship != EFriendRelationship.RequestRecipient)
                decision.Change.TrySetResult(friend.Relationship);
            if (friend.Relationship is EFriendRelationship.Friend or EFriendRelationship.RequestRecipient)
            {
                people[id] = (friend.Relationship, people.GetValueOrDefault(id).Profile ?? new Profile(id.ToString()));
                if (list.Incremental) friends.RequestFriendInfo(friend.SteamID);
            }
            else people.Remove(id);
        }
    }

    public void Update(SteamFriends.PersonaStateCallback update)
    {
        var id = update.FriendID.ConvertToUInt64();
        if (!people.TryGetValue(id, out var person)) return;
        var profile = person.Profile.Update(update);
        people[id] = (person.Relation, profile);
        // A presence/game change can arrive without RP. Request just the
        // missing flag, never re-request in response to the snapshot itself.
        if (person.Relation == EFriendRelationship.Friend && profile.game != null &&
            profile.presence != nameof(EPersonaState.Invisible) &&
            !update.StatusFlags.HasFlag(EClientPersonaStateFlag.RichPresence) &&
            (profile.game != person.Profile.game || profile.presence != person.Profile.presence))
            friends.RequestFriendInfo(update.FriendID, EClientPersonaStateFlag.RichPresence);
    }

    Profile Snapshot(Profile profile) => rich?.Include(profile) ?? profile;

    public (int, object) List(EFriendRelationship relation)
    {
        if (!synchronized) return (409, new { error = "friends_syncing" });
        return (200, people.Values.Where(item => item.Relation == relation)
            .Select(item => relation == EFriendRelationship.Friend ? Snapshot(item.Profile) : item.Profile).ToArray());
    }

    public ulong? NextRequest()
    {
        var requests = people.Where(item => item.Value.Relation == EFriendRelationship.RequestRecipient)
            .Select(item => item.Key).Order().ToArray();
        if (requests.Length == 0) return null;
        lastAttempt = requests.FirstOrDefault(id => id > lastAttempt, requests[0]);
        return lastAttempt;
    }

    public bool Synchronized => synchronized;

    public async Task<(int, object)> Player(ulong id)
    {
        if (people.TryGetValue(id, out var person) && person.Relation == EFriendRelationship.Friend &&
            person.Profile.name != null)
            return (200, Snapshot(person.Profile));
        var result = await player.GetPlayerLinkDetails(new() { steamids = { id } });
        if (result.Result != EResult.OK) return (502, new { error = result.Result.ToString() });
        var account = result.Body.accounts.SingleOrDefault(item => item.public_data?.steamid == id);
        if (account == null) return (404, new { error = "player_unavailable" });
        return (200, Profile.From(account));
    }

    public async Task<(int, object)> Respond(ulong id, bool accept)
    {
        if (!synchronized) return (409, new { error = "friends_syncing" });
        if (!people.TryGetValue(id, out var person) || person.Relation != EFriendRelationship.RequestRecipient ||
            friends.GetFriendRelationship(new SteamID(id)) != EFriendRelationship.RequestRecipient)
            return (409, new { error = "no_incoming_request" });
        var decision = new Decision(id, new(TaskCreationOptions.RunContinuationsAsynchronously));
        if (Interlocked.CompareExchange(ref pendingDecision, decision, null) != null)
            return (409, new { error = "decision_in_progress" });
        try
        {
            if (accept)
            {
                var result = await player.AddFriend(new() { steamid = id });
                if (result.Result != EResult.OK) return (502, new { error = result.Result.ToString() });
                return await Confirm(id, true, Accepted(id, result.Body), decision.Change.Task);
            }
            var removal = await player.RemoveFriend(new() { steamid = id });
            if (removal.Result != EResult.OK) return (502, new { error = removal.Result.ToString() });
            return await Confirm(id, false, Declined(id, removal.Body), decision.Change.Task);
        }
        finally { Interlocked.Exchange(ref pendingDecision, null); }
    }

    public static async Task<(int, object)> Confirm(ulong id, bool accept, (int, object) result,
        Task<EFriendRelationship> change)
    {
        if (result.Item1 != 409) return result;
        try
        {
            var actual = await change.WaitAsync(TimeSpan.FromSeconds(3));
            if (actual != (accept ? EFriendRelationship.Friend : EFriendRelationship.None)) return result;
            return (200, new { steamId = id.ToString(), status = accept ? "accepted" : "declined" });
        }
        catch (TimeoutException) { return result; }
    }

    public static (int, object) Accepted(ulong id, CPlayer_AddFriend_Response response)
    {
        if (response.ShouldSerializeresult() && (EResult)response.result != EResult.OK)
            return (502, new { error = ((EResult)response.result).ToString() });
        if (response.invite_sent || response.friend_relationship != (uint)EFriendRelationship.Friend)
            return (409, new { error = "accept_unconfirmed" });
        return (200, new { steamId = id.ToString(), status = "accepted" });
    }

    public static (int, object) Declined(ulong id, CPlayer_RemoveFriend_Response response)
    {
        if (!response.ShouldSerializefriend_relationship() ||
            response.friend_relationship != (uint)EFriendRelationship.None)
            return (409, new { error = "decline_unconfirmed" });
        return (200, new { steamId = id.ToString(), status = "declined" });
    }

    public void RemoveHandledRequest(ulong id)
    {
        if (people.TryGetValue(id, out var person) && person.Relation == EFriendRelationship.RequestRecipient)
            people.Remove(id);
    }
}
