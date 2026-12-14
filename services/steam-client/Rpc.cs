using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Tasks;
using SteamKit2;
using SteamKit2.Internal;
using Community = SteamKit2.WebUI.Internal.Community;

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

    static readonly Dictionary<string, MethodInfo> Methods = Catalog();

    static Dictionary<string, MethodInfo> Catalog()
    {
        var methods = new Dictionary<string, MethodInfo>(StringComparer.Ordinal);
        void Include(Type service, params string[] names)
        {
            foreach (var name in names)
            {
                var method = service.GetMethod(name, BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly);
                if (method == null || method.GetParameters().Length != 1 ||
                    method.ReturnType.GetGenericTypeDefinition() != typeof(AsyncJob<>))
                    throw new InvalidOperationException($"Invalid SDK method {name}");
                methods.Add($"{service.Name}.{name}", method);
            }
        }
        Include(typeof(Player), "GetOwnedGames", "GetGameBadgeLevels", "GetProfileBackground",
            "GetMiniProfileBackground", "GetAvatarFrame", "GetAnimatedAvatar", "GetSteamDeckKeyboardSkin",
            "GetProfileItemsEquipped", "GetTopAchievementsForGames", "GetAchievementsProgress",
            "GetGameAchievements", "GetUserAchievements", "GetGlobalAchievementPercentages",
            "GetUserStats", "GetFavoriteBadge", "GetProfileCustomization", "GetProfileThemesAvailable");
        Include(typeof(Store), "GetMostPopularTags", "GetLocalizedNameForTags", "GetTagList");
        Include(typeof(Community), "GetAppRichPresenceLocalization", "GetApps", "GetClanMetadata");
        Include(typeof(Econ), "GetAssetClassInfo", "GetAssetPropertySchema");
        return methods;
    }

    readonly Dictionary<Type, object> services;
    public Rpc(SteamUnifiedMessages messages)
    {
        services = new()
        {
            [typeof(Player)] = messages.CreateService<Player>(),
            [typeof(Store)] = messages.CreateService<Store>(),
            [typeof(Community)] = messages.CreateService<Community>(),
            [typeof(Econ)] = messages.CreateService<Econ>()
        };
    }

    static object Describe(Type type)
    {
        if (type == typeof(ulong)) return "uint64-string";
        if (type == typeof(long)) return "int64-string";
        if (type == typeof(byte[])) return "base64-string";
        if (type == typeof(string)) return "string";
        if (type == typeof(bool)) return "boolean";
        if (type.IsEnum) return Enum.GetNames(type).ToDictionary(name => name, name => Convert.ToInt32(Enum.Parse(type, name)));
        if (type.IsPrimitive) return type.Name;
        if (type.IsGenericType && type.GetGenericTypeDefinition() == typeof(List<>))
            return new[] { Describe(type.GenericTypeArguments[0]) };
        return type.GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .ToDictionary(property => property.Name, property => Describe(property.PropertyType));
    }

    public static object Decode(Type type, JsonElement parameters)
    {
        if (parameters.ValueKind == JsonValueKind.Undefined) return Activator.CreateInstance(type)!;
        if (parameters.ValueKind != JsonValueKind.Object) throw new JsonException();
        foreach (var property in parameters.EnumerateObject())
        {
            if (property.Value.ValueKind == JsonValueKind.Null) throw new JsonException();
            if (property.Name == "steamid" && (property.Value.ValueKind != JsonValueKind.String ||
                (type == typeof(SteamKit2.WebUI.Internal.CCommunity_GetClanMetadata_Request)
                    ? !ulong.TryParse(property.Value.GetString(), out var id) || !new SteamID(id).IsClanAccount
                    : new PlayerQuery(property.Value.GetString()).Id() == null))) throw new JsonException();
        }
        return parameters.Deserialize(type, Json)!;
    }

    public static Task<(int, object)> Dispatch(RpcRequest? request, Rpc? session, string status)
    {
        static Task<(int, object)> Reply(int code, object body) => Task.FromResult((code, body));
        if (request?.action == "list")
            return Reply(200, Methods.Keys.Where(key => key.Contains(request.filter ?? "", StringComparison.OrdinalIgnoreCase)).Order().ToArray());
        if (request?.action is not ("describe" or "call")) return Reply(400, new { error = "invalid_action" });
        if (request.method == null || !Methods.TryGetValue(request.method, out var method))
            return Reply(404, new { error = "unknown_method" });
        var type = method.GetParameters()[0].ParameterType;
        if (request.action == "describe")
            return Reply(200, new { method = request.method, parameters = Describe(type) });
        object input;
        try { input = Decode(type, request.parameters); }
        catch (JsonException) { return Reply(400, new { error = "invalid_parameters", method = request.method }); }
        if (session == null) return Reply(409, new { error = "not_online", status });
        dynamic job = method.Invoke(session.services[method.DeclaringType!], new[] { input })!;
        return Complete(job.ToTask());
    }

    internal static async Task<(int, object)> Complete(dynamic task)
    {
        var response = await task;
        EResult result = response.Result;
        if (result != EResult.OK) return (502, new { error = result.ToString() });
        object body = response.Body;
        return (200, JsonSerializer.SerializeToElement(body, Json));
    }
}
