using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

record Identity(string Name, ulong SteamId);
record Account(Identity? Binding, string? Token);
sealed class CredentialException : Exception;

sealed class PrivateState(HttpClient? client) : IDisposable
{
    static ReadOnlySpan<byte> Format => "steam-client/account/v2"u8;
    EntityTagHeaderValue? version;
    public Account Data { get; private set; } = new(null, null);

    public static HttpClient Connect()
    {
        var path = Environment.GetEnvironmentVariable("LXBOT_CREDENTIAL_SOCKET")
            ?? throw new CredentialException();
        var endpoint = new UnixDomainSocketEndPoint(path);
        return new HttpClient(new SocketsHttpHandler
        {
            UseProxy = false,
            AllowAutoRedirect = false,
            ConnectCallback = async (_, stop) =>
            {
                var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
                try
                {
                    await socket.ConnectAsync(endpoint, stop);
                    return new NetworkStream(socket, ownsSocket: true);
                }
                catch
                {
                    socket.Dispose();
                    throw;
                }
            }
        }) { BaseAddress = new Uri("http://localhost/"), Timeout = TimeSpan.FromSeconds(8) };
    }

    async Task Load()
    {
        using var response = await client!.GetAsync("/");
        var tag = response.Headers.ETag ?? throw new CredentialException();
        if (response.StatusCode == HttpStatusCode.NoContent && tag.Tag == "\"0\"")
            Data = new(null, null);
        else if (response.StatusCode == HttpStatusCode.OK && tag.Tag != "\"0\"")
        {
            var bytes = await response.Content.ReadAsByteArrayAsync();
            try
            {
                var account = JsonSerializer.Deserialize<Account>(bytes) ?? throw new CredentialException();
                if (account.Binding is { } bound && (bound.SteamId == 0 || string.IsNullOrWhiteSpace(bound.Name))
                    || account.Token != null && (account.Binding == null || account.Token.Length == 0))
                    throw new CredentialException();
                Data = account;
            }
            finally { CryptographicOperations.ZeroMemory(bytes); }
        }
        else throw new CredentialException();
        version = tag;
    }

    public async Task Restore(string directory, string? keyPath)
    {
        await Load();
        var path = Path.Combine(directory, "account.bin");
        if (!File.Exists(path)) return;
        var key = File.ReadAllBytes(keyPath ?? throw new CredentialException());
        using var cipher = new AesGcm(key, 16);
        CryptographicOperations.ZeroMemory(key);
        var file = File.ReadAllBytes(path);
        if (!file.AsSpan().StartsWith(Format) || file.Length < Format.Length + 28)
            throw new InvalidDataException();
        var plain = new byte[file.Length - Format.Length - 28];
        JsonNode legacy;
        try
        {
            cipher.Decrypt(file.AsSpan(Format.Length, 12), file.AsSpan(Format.Length + 28),
                file.AsSpan(Format.Length + 12, 16), plain, Format);
            legacy = JsonNode.Parse(plain) ?? throw new InvalidDataException();
        }
        finally { CryptographicOperations.ZeroMemory(plain); }
        var existing = legacy.Deserialize<Account>() ?? throw new InvalidDataException();
        if (version!.Tag == "\"0\"")
        {
            await Save(existing);
            await Load();
        }
        if (Data != existing) throw new CredentialException();
        legacy["Token"] = null;
        var archive = JsonSerializer.SerializeToUtf8Bytes(legacy);
        try
        {
            var encrypted = new byte[Format.Length + 28 + archive.Length];
            Format.CopyTo(encrypted);
            RandomNumberGenerator.Fill(encrypted.AsSpan(Format.Length, 12));
            cipher.Encrypt(encrypted.AsSpan(Format.Length, 12), archive, encrypted.AsSpan(Format.Length + 28),
                encrypted.AsSpan(Format.Length + 12, 16), Format);
            File.WriteAllBytes(path + ".new", encrypted);
            File.Move(path + ".new", Path.Combine(directory, "mailboxes.bin"), true);
            File.Delete(path);
        }
        finally { CryptographicOperations.ZeroMemory(archive); }
    }

    public async Task<bool> Bind(Identity owner, string token)
    {
        if (owner.SteamId == 0 || string.IsNullOrWhiteSpace(owner.Name) || string.IsNullOrEmpty(token))
            throw new InvalidDataException();
        if (Data.Binding is { } bound && bound.SteamId != owner.SteamId) return false;
        await Save(new(owner, token));
        return true;
    }

    public async Task Save(Account data)
    {
        if (Data == data) return;
        var bytes = JsonSerializer.SerializeToUtf8Bytes(data);
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Put, "/") { Content = new ByteArrayContent(bytes) };
            request.Headers.IfMatch.Add(version ?? throw new CredentialException());
            using var response = await client!.SendAsync(request);
            if (response.StatusCode != HttpStatusCode.NoContent) throw new CredentialException();
            version = response.Headers.ETag ?? throw new CredentialException();
            Data = data;
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException or CredentialException)
        {
            try { await Load(); }
            catch (Exception) { throw new CredentialException(); }
            if (Data != data) throw new CredentialException();
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    public void Dispose() => client?.Dispose();
}
