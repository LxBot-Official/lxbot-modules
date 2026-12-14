using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using System.Threading.Tasks;
using SteamKit2;
using SteamKit2.Internal;

sealed record RpcRequest(string action, string? method, JsonElement parameters, string? filter);

sealed class Rpc
{
    sealed class IntegerConverter<T> : JsonConverter<T> where T : struct, System.Numerics.IBinaryInteger<T>
    {
        public override T Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options)
        {
            if (reader.TokenType != JsonTokenType.String ||
                !T.TryParse(reader.GetString(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var id)
                || id.ToString(null, CultureInfo.InvariantCulture) != reader.GetString()) throw new JsonException();
            return id;
        }

        public override void Write(Utf8JsonWriter writer, T id, JsonSerializerOptions options) =>
            writer.WriteStringValue(id.ToString(null, CultureInfo.InvariantCulture));
    }

    static readonly JsonSerializerOptions Json = new()
    {
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        AllowDuplicateProperties = false,
        PreferredObjectCreationHandling = JsonObjectCreationHandling.Populate,
        Converters = { new IntegerConverter<ulong>(), new IntegerConverter<long>() }
    };

    static readonly JsonSerializerOptions Output = new(Json)
    {
        TypeInfoResolver = new DefaultJsonTypeInfoResolver().WithAddedModifier(info =>
        {
            foreach (var property in info.Properties)
                if (property.Name is "account_name" or "ipaddress" or "ticket" or "rtmp_token" or
                    "user_waitlist_token" or "queue_waitlist_token" or "notificaton_token")
                    property.ShouldSerialize = (_, _) => false;
        })
    };

    static readonly Dictionary<string, MethodInfo> Methods = Catalog();

    static Dictionary<string, MethodInfo> Catalog()
    {
        var methods = new Dictionary<string, MethodInfo>(StringComparer.Ordinal);
        foreach (var service in typeof(SteamUnifiedMessages).Assembly.GetExportedTypes())
        {
            if (service.IsAbstract || !service.IsSubclassOf(typeof(SteamUnifiedMessages.UnifiedService)) ||
                service.Namespace is not ("SteamKit2.Internal" or "SteamKit2.WebUI.Internal") ||
                (service.Name.EndsWith("Client", StringComparison.Ordinal) && service.Name != "GameServerClient") ||
                service.Name is "Authentication" or "AuthenticationSupport" or "Credentials" or "TwoFactor"
                    or "Offline" or "Parental" or "Secrets" or "RemoteClient" or "SiteLicense" or "PartnerApps"
                    or "ContentBuilder") continue;
            foreach (var method in service.GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly))
            {
                var result = method.ReturnType;
                if (method.GetParameters().Length != 1 ||
                    (result != typeof(void) && !(result.IsGenericType && result.GetGenericTypeDefinition() == typeof(AsyncJob<>)))) continue;
                var name = $"{service.Name}.{method.Name}";
                if (name is "Econ.GetTradeOfferAccessToken" or "Econ.ClientGetItemShopOverlayAuthURL"
                    or "Cloud.GetClientEncryptionKey" or "Cloud.BeginHTTPUpload" or "Cloud.BeginUGCUpload"
                    or "Cloud.ClientBeginFileUpload" or "Cloud.ClientFileDownload" or "Shader.GetStaleBucket"
                    or "ContentServerDirectory.GetCDNAuthToken" or "ContentServerDirectory.RequestPeerContentServer"
                    or "ContentServerDirectory.GetManifestRequestCode" or "Broadcast.BeginBroadcastSession"
                    or "Broadcast.StartBroadcastUpload" or "Broadcast.WatchBroadcast" or "Broadcast.GetRTMPInfo"
                    or "Broadcast.SetRTMPInfo" or "Video.ClientGetVideoURL") continue;
                methods.Add(name, method);
            }
        }
        return methods;
    }

    static bool OwnerOnly(MethodInfo method) => method.DeclaringType!.Name switch
    {
        "Player" => method.Name is "GetPlayerLinkDetails" or "GetRecentPlaytimeSessionsForChild"
            or "GetMutualFriendsForIncomingInvites" or "GetNicknameList" or "GetTextFilterWords"
            or "GetPerFriendPreferences" or "SetPerFriendPreferences" or "AcceptSSA" or "IgnoreFriend"
            or "SetCommunityPreferences" or "RecordDisconnectedPlaytime",
        "UserAccount" => method.Name is not ("CreateFriendInviteToken" or "ViewFriendInviteToken"),
        "Store" => method.Name is "RegisterCDKey" or "UpdatePackageReservations" or "QueueWishlistDemoEmailToFire",
        "PublishedFile" => method.Name is "Delete" or "Update" or "Publish" or "SetSubscriptionListFromCollection"
            or "SanctionPublishedFile" or "AcquitPublishedFile",
        "Community" => method.Name is "DeleteCommentFromThread" or "SanctionComment" or "SetRecommendationBotReviewStatus",
        "Broadcast" => method.Name is "GetBroadcastUploadStats" or "EndBroadcastSession" or "RemoveUserChatText",
        "StoreBrowse" or "StoreQuery" or "Econ" or "EconMarket" or "CommunityLinkFilter"
            or "GameServers" or "SteamTV" or "Workshop" or "UserNews" or "UserGameActivity"
            or "UserReviews" or "Chat" => false,
        _ => true
    };

    readonly SteamUnifiedMessages messages;
    readonly SteamFriends friends;
    readonly Friends roster;
    readonly Dictionary<Type, object> services = new();
    public Rpc(SteamClient client, Friends roster)
    {
        messages = client.GetHandler<SteamUnifiedMessages>()!;
        friends = client.GetHandler<SteamFriends>()!;
        this.roster = roster;
    }

    object Service(Type type)
    {
        if (!services.TryGetValue(type, out var service))
        {
            service = typeof(SteamUnifiedMessages).GetMethod(nameof(SteamUnifiedMessages.CreateService))!
                .MakeGenericMethod(type).Invoke(messages, null)!;
            services.Add(type, service);
        }
        return service;
    }

    static object Describe(Type type, HashSet<Type> parents)
    {
        if (type == typeof(ulong)) return "uint64-string";
        if (type == typeof(long)) return "int64-string";
        if (type == typeof(byte[])) return "base64-string";
        if (type == typeof(string)) return "string";
        if (type == typeof(bool)) return "boolean";
        if (type.IsEnum) return Enum.GetNames(type).ToDictionary(name => name, name => Convert.ToInt32(Enum.Parse(type, name)));
        if (type.IsPrimitive) return type.Name;
        if (type.IsGenericType && type.GetGenericTypeDefinition() == typeof(List<>))
            return new[] { Describe(type.GenericTypeArguments[0], parents) };
        if (!parents.Add(type)) return new { recursive = type.Name };
        var fields = type.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .ToDictionary(property => property.Name, property => Describe(property.PropertyType, parents));
        parents.Remove(type);
        return fields;
    }

    public static object Decode(Type type, JsonElement parameters)
    {
        if (parameters.ValueKind == JsonValueKind.Undefined) return Activator.CreateInstance(type)!;
        if (parameters.ValueKind != JsonValueKind.Object) throw new JsonException();
        foreach (var property in parameters.EnumerateObject())
            if (property.Value.ValueKind == JsonValueKind.Null) throw new JsonException();
        return parameters.Deserialize(type, Json)!;
    }

    public static Task<(int, object)> Dispatch(RpcRequest? request, Rpc? session, string status, bool owner)
    {
        static Task<(int, object)> Reply(int code, object body) => Task.FromResult((code, body));
        if (request?.action == "list")
            return Reply(200, Methods.Keys.Where(key => key.Contains(request.filter ?? "", StringComparison.OrdinalIgnoreCase)).Order().ToArray());
        if (request?.action is not ("describe" or "call")) return Reply(400, new { error = "invalid_action" });
        if (request.method == null || !Methods.TryGetValue(request.method, out var method))
            return Reply(404, new { error = "unknown_method" });
        var type = method.GetParameters()[0].ParameterType;
        var restricted = OwnerOnly(method);
        var notification = method.ReturnType == typeof(void);
        if (request.action == "describe")
            return Reply(200, new { method = request.method, parameters = Describe(type, new()), notification,
                access = restricted ? "owner-dm" : "shared", path = restricted ? "/rpc/owner" : "/rpc" });
        if (restricted && !owner) return Reply(403, new { error = "owner_scope_required" });
        object input;
        try { input = Decode(type, request.parameters); }
        catch (JsonException) { return Reply(400, new { error = "invalid_parameters", method = request.method }); }
        ulong? target = input switch
        {
            CPlayer_AddFriend_Request add => add.steamid,
            CPlayer_RemoveFriend_Request remove => remove.steamid,
            _ => null
        };
        if (target.HasValue && new PlayerQuery(target.Value.ToString()).Id() == null)
            return Reply(400, new { error = "invalid_steam_id" });
        if (session == null) return Reply(409, new { error = "not_online", status });
        if (!owner && target.HasValue)
        {
            if (!session.roster.Synchronized) return Reply(409, new { error = "friends_syncing" });
            var relationship = session.friends.GetFriendRelationship(new SteamID(target.Value));
            if (input is CPlayer_AddFriend_Request ? relationship == EFriendRelationship.RequestRecipient :
                relationship != EFriendRelationship.RequestInitiator)
                return Reply(403, new { error = "owner_scope_required" });
        }
        var result = method.Invoke(session.Service(method.DeclaringType!), new[] { input });
        if (notification) return Reply(200, new { dispatched = true });
        dynamic job = result!;
        return Complete(job.ToTask());
    }

    internal static async Task<(int, object)> Complete(dynamic task)
    {
        var response = await task;
        EResult result = response.Result;
        if (result != EResult.OK) return (502, new { error = result.ToString() });
        object body = response.Body;
        return (200, JsonSerializer.SerializeToElement(body, Output));
    }
}
